/** Conservative namespaced-storage guard derived from the compiler AST, not hand-written schemas.
 * Root *Storage structs may append fields. Nested structs/enums and slot bindings must stay identical.
 * This deliberately rejects some safe refactors; it cannot prove arbitrary assembly storage safety.
 */
import { artifacts } from "hardhat";
import { keccak256 } from "viem";
import { readFile } from "node:fs/promises";
import type {
  SourceUnit,
  FunctionDefinition,
  Expression,
  StructDefinition,
  EnumDefinition,
  TypeName,
  VariableDeclaration,
} from "solidity-ast";
import { storageSchema, type StorageSnapshot } from "./records.js";

type CompilerSources = Record<string, { ast: SourceUnit }>;
type Definitions = Map<
  number,
  { node: StructDefinition | EnumDefinition; key: string }
>;

function stable(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stable);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(
        ([key]) =>
          ![
            "id",
            "src",
            "referencedDeclaration",
            "typeDescriptions",
            "scope",
            "externalReferences",
            "functionReturnParameters",
            "assignments",
            "nameLocation",
            "nativeSrc",
          ].includes(key),
      )
      .map(([key, value]) => [key, stable(value)]),
  );
}
// Resolve the Compose convention: a getter returns a struct pointer, assigns a
// constant to a local position, then sets the pointer's .slot in assembly.
function storageSlot(
  getter: FunctionDefinition,
  constants: Map<number, Expression>,
) {
  const [pointer] = getter.returnParameters.parameters;
  const positions = new Map<string, number>();
  for (const statement of getter.body?.statements ?? []) {
    if (
      statement.nodeType === "VariableDeclarationStatement" &&
      statement.initialValue?.nodeType === "Identifier"
    ) {
      const [local] = statement.declarations;
      const id = statement.initialValue.referencedDeclaration;
      if (local && id != null) positions.set(local.name, id);
    }
    if (statement.nodeType !== "InlineAssembly") continue;
    for (const assignment of statement.AST.statements) {
      if (
        assignment.nodeType !== "YulAssignment" ||
        assignment.variableNames[0]?.name !== pointer.name + ".slot" ||
        assignment.value.nodeType !== "YulIdentifier"
      )
        continue;
      const id = positions.get(assignment.value.name);
      if (id === undefined) continue;
      const value = constants.get(id);
      if (
        value?.nodeType === "FunctionCall" &&
        value.expression.nodeType === "Identifier" &&
        value.expression.name === "keccak256"
      ) {
        const [literal] = value.arguments;
        if (literal?.nodeType === "Literal" && literal.kind === "string")
          return keccak256(`0x${literal.hexValue}`);
      }
      if (
        value?.nodeType === "Literal" &&
        value.value &&
        /^0x[0-9a-f]{64}$/i.test(value.value)
      )
        return value.value.toLowerCase();
    }
  }
}

function fieldType(member: VariableDeclaration) {
  if (!member.typeName)
    throw new Error(`Missing storage type for ${member.name}`);
  return member.typeName;
}

function typeString(type: TypeName) {
  const text = type.typeDescriptions.typeString;
  if (!text) throw new Error(`Missing compiler type for ${type.nodeType}`);
  return text;
}

// Unlike a compiler type string, this shape is independent of the name of the
// declaring facet. A nested type change still changes the enclosing field.
function slotType(
  type: TypeName,
  definitions: Definitions,
  visiting = new Set<number>(),
): string {
  if (type.nodeType === "Mapping")
    return `mapping(${slotType(type.keyType, definitions, visiting)} => ${slotType(type.valueType, definitions, visiting)})`;
  if (type.nodeType === "ArrayTypeName") {
    const suffix = typeString(type).match(/\[\d*\]$/);
    if (!suffix)
      throw new Error(`Invalid array storage type ${typeString(type)}`);
    return slotType(type.baseType, definitions, visiting) + suffix[0];
  }
  if (type.nodeType !== "UserDefinedTypeName") return typeString(type);
  const def = definitions.get(type.referencedDeclaration)?.node;
  if (!def) return typeString(type);
  if (visiting.has(def.id)) return `recursive(${def.name})`;
  const path = new Set(visiting).add(def.id);
  return (
    def.nodeType +
    JSON.stringify(
      def.members.map((member) => [
        member.name,
        member.nodeType === "VariableDeclaration"
          ? slotType(fieldType(member), definitions, path)
          : null,
      ]),
    )
  );
}

export async function storageSnapshot(
  names: readonly string[],
): Promise<StorageSnapshot> {
  const result: StorageSnapshot = { structs: {}, bindings: {} };
  const builds = new Map<string, Map<string, Set<string>>>();
  for (const name of names) {
    const { buildInfoId, inputSourceName, contractName } =
      await artifacts.readArtifact(name);
    if (!buildInfoId || !inputSourceName)
      throw new Error(`Missing compiler AST for ${name}`);
    const sources = builds.get(buildInfoId) ?? new Map<string, Set<string>>();
    const contracts = sources.get(inputSourceName) ?? new Set<string>();
    contracts.add(contractName);
    sources.set(inputSourceName, contracts);
    builds.set(buildInfoId, sources);
  }
  for (const [build, roots] of builds) {
    const file = await artifacts.getBuildInfoOutputPath(build);
    if (!file) throw new Error(`Missing compiler output ${build}`);
    const { output }: { output: { sources: CompilerSources } } = JSON.parse(
      await readFile(file, "utf8"),
    );
    // A compiler job may contain other diamonds. Follow only the selected
    // artifacts and their imports, using solc's exact source names.
    const reachable = new Map<string, SourceUnit>();
    function include(source: string) {
      if (reachable.has(source)) return;
      const ast = output.sources[source]?.ast;
      if (!ast) throw new Error(`Missing source AST for ${source}`);
      reachable.set(source, ast);
      for (const node of ast.nodes)
        if (node.nodeType === "ImportDirective") include(node.absolutePath);
    }
    for (const source of roots.keys()) include(source);
    const definitions: Definitions = new Map();
    const constants = new Map<number, Expression>();
    const getters: FunctionDefinition[] = [];
    for (const [source, ast] of reachable) {
      const selected = roots.get(source);
      const included = new Set<number>();
      if (selected) {
        for (const name of selected) {
          const contract = ast.nodes.find(
            (n) => n.nodeType === "ContractDefinition" && n.name === name,
          );
          if (contract?.nodeType !== "ContractDefinition")
            throw new Error(`Missing contract AST for ${source}:${name}`);
          for (const id of contract.linearizedBaseContracts) included.add(id);
        }
      }
      for (const declaration of ast.nodes) {
        const contract =
          declaration.nodeType === "ContractDefinition"
            ? declaration
            : undefined;
        if (contract && selected && !included.has(contract.id)) continue;
        for (const node of contract ? contract.nodes : [declaration]) {
          if (
            node.nodeType === "StructDefinition" ||
            node.nodeType === "EnumDefinition"
          ) {
            definitions.set(node.id, {
              node,
              key: `${source}:${node.canonicalName}`,
            });
            continue;
          }
          if (
            node.nodeType === "VariableDeclaration" &&
            node.constant &&
            node.value
          ) {
            constants.set(node.id, node.value);
            if (!/STORAGE.*(POSITION|SLOT)|^(POSITION|SLOT)$/.test(node.name))
              continue;
          } else if (
            node.nodeType === "FunctionDefinition" &&
            node.returnParameters.parameters[0]?.storageLocation ===
              "storage" &&
            node.body
          ) {
            getters.push(node);
          } else continue;
          const scope = contract ? contract.name + "." : "";
          const key = `${source}:${scope}${node.name}`;
          const value = JSON.stringify(
            stable(
              node.nodeType === "FunctionDefinition" ? node.body : node.value,
            ),
          );
          if (result.bindings[key] && result.bindings[key] !== value)
            throw new Error(`Conflicting storage binding ${key}`);
          result.bindings[key] = value;
        }
      }
    }
    for (const getter of getters) {
      const slot = storageSlot(getter, constants);
      if (!slot) continue;
      const type = fieldType(getter.returnParameters.parameters[0]);
      if (type.nodeType !== "UserDefinedTypeName") continue;
      const root = definitions.get(type.referencedDeclaration)?.node;
      if (root?.nodeType !== "StructDefinition") continue;
      const key = "slot:" + slot;
      const fields = root.members.map(
        (m) => `${m.name}:${slotType(fieldType(m), definitions)}`,
      );
      const previous = result.structs[key];
      if (
        previous &&
        previous.fields.some(
          (field, i) => i < fields.length && field !== fields[i],
        )
      )
        throw new Error(`Conflicting storage layouts at ${key}`);
      if (!previous || previous.fields.length < fields.length)
        result.structs[key] = {
          appendable: /Storage$/.test(root.name),
          fields,
        };
    }
    const visited = new Set<number>();
    const nested = new Set<number>();
    function visitType(type: TypeName) {
      if (type.nodeType === "Mapping") {
        visitType(type.keyType);
        visitType(type.valueType);
      } else if (type.nodeType === "ArrayTypeName") visitType(type.baseType);
      else if (type.nodeType === "UserDefinedTypeName")
        visit(type.referencedDeclaration);
    }
    function visit(id: number, root = false) {
      if (!root) nested.add(id);
      if (visited.has(id)) return;
      const def = definitions.get(id);
      if (!def) return;
      visited.add(id);
      if (def.node.nodeType === "StructDefinition")
        for (const member of def.node.members) visitType(fieldType(member));
    }
    for (const [id, { node }] of definitions)
      if (node.nodeType === "StructDefinition" && /Storage$/.test(node.name))
        visit(id, true);
    for (const id of visited) {
      const { node, key } = definitions.get(id)!;
      const value = {
        appendable: /Storage$/.test(node.name) && !nested.has(id),
        fields: node.members.map(
          (m) =>
            `${m.name}:${m.nodeType === "EnumValue" ? "enum" : typeString(fieldType(m))}`,
        ),
      };
      if (
        result.structs[key] &&
        JSON.stringify(result.structs[key]) !== JSON.stringify(value)
      )
        throw new Error(`Conflicting storage definition ${key}`);
      result.structs[key] = value;
    }
  }
  return storageSchema.parse(result);
}

export function assertStorageCompatible(
  before: StorageSnapshot,
  after: StorageSnapshot,
): void {
  for (const [key, old] of Object.entries(before.structs)) {
    const next = after.structs[key];
    if (
      !next ||
      (!old.appendable && next.fields.length !== old.fields.length) ||
      next.fields.length < old.fields.length ||
      old.fields.some((field, i) => field !== next.fields[i])
    )
      throw new Error(`Unsafe storage layout change: ${key}`);
  }
  for (const [key, old] of Object.entries(before.bindings))
    if (after.bindings[key] !== old)
      throw new Error(`Storage slot binding changed: ${key}`);
}

/** Retired facets leave their namespaces on chain. Keep their last known definitions
 * so reintroducing a namespace is checked against its original layout. */
export function retainRetiredStorage(
  before: StorageSnapshot,
  current: StorageSnapshot,
): StorageSnapshot {
  return {
    structs: { ...before.structs, ...current.structs },
    bindings: { ...before.bindings, ...current.bindings },
  };
}
