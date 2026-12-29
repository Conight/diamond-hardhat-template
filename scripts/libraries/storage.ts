/** Conservative namespaced-storage guard derived from the compiler AST, not hand-written schemas.
 * Root *Storage structs may append fields. Nested structs/enums and slot bindings must stay identical.
 * This deliberately rejects some safe refactors; it cannot prove arbitrary assembly storage safety.
 */
import { artifacts } from "hardhat";
import { keccak256 } from "viem";
import { readFile } from "node:fs/promises";
import type { StorageSnapshot } from "./types.js";
type Ast = { [key: string]: any };
function walk(node: unknown, fn: (node: Ast) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, fn);
    return;
  }
  fn(node as Ast);
  for (const value of Object.values(node)) walk(value, fn);
}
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
function storageSlot(getter: Ast, constants: Map<number, Ast>) {
  const [pointer] = getter.returnParameters.parameters;
  const statements = getter.body?.statements ?? [];
  for (const statement of statements) {
    for (const assignment of statement.AST?.statements ?? []) {
      if (assignment.variableNames?.[0]?.name !== pointer.name + ".slot")
        continue;
      const variable = statements.find(
        (s: Ast) =>
          s.nodeType === "VariableDeclarationStatement" &&
          s.declarations[0]?.name === assignment.value?.name,
      );
      const value = constants.get(
        variable?.initialValue?.referencedDeclaration,
      );
      const literal = value?.arguments?.[0];
      if (
        value?.expression?.name === "keccak256" &&
        literal?.nodeType === "Literal" &&
        literal.kind === "string"
      )
        return keccak256(`0x${literal.hexValue}`);
      if (
        value?.nodeType === "Literal" &&
        /^0x[0-9a-f]{64}$/i.test(value.value)
      )
        return value.value.toLowerCase();
    }
  }
}

type Definitions = Map<number, { node: Ast; key: string }>;

// Unlike a compiler type string, this shape is independent of the name of the
// declaring facet. A nested type change still changes the enclosing field.
function slotType(
  type: Ast,
  definitions: Definitions,
  visiting = new Set<number>(),
): string {
  if (type.nodeType === "Mapping")
    return `mapping(${slotType(type.keyType, definitions, visiting)} => ${slotType(type.valueType, definitions, visiting)})`;
  if (type.nodeType === "ArrayTypeName")
    return (
      slotType(type.baseType, definitions, visiting) +
      type.typeDescriptions.typeString.match(/\[\d*\]$/)[0]
    );
  const def = definitions.get(type.referencedDeclaration)?.node;
  if (!def) return type.typeDescriptions.typeString;
  if (visiting.has(def.id)) return `recursive(${def.name})`;
  const path = new Set(visiting).add(def.id);
  return (
    def.nodeType +
    JSON.stringify(
      def.members.map((member: Ast) => [
        member.name,
        member.typeName && slotType(member.typeName, definitions, path),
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
    const id = await artifacts.getBuildInfoId(name);
    if (!id) throw new Error(`Missing compiler AST for ${name}`);
    const sources = builds.get(id) ?? new Map<string, Set<string>>();
    const { sourceName, contractName } = await artifacts.readArtifact(name);
    const contracts = sources.get(sourceName) ?? new Set<string>();
    contracts.add(contractName);
    sources.set(sourceName, contracts);
    builds.set(id, sources);
  }
  for (const [build, roots] of builds) {
    const file = await artifacts.getBuildInfoOutputPath(build);
    if (!file) throw new Error(`Missing compiler output ${build}`);
    const { output } = JSON.parse(await readFile(file, "utf8"));
    // A compiler job can contain unrelated contracts. Only snapshot the selected
    // facets' transitive source dependencies, otherwise adding a test contract
    // or an unrelated diamond can change another diamond's storage baseline.
    const reachable = new Set<string>();
    const sourceKeys = new Map(
      Object.keys(output.sources).map((key) => [key.replace(/^\.\//, ""), key]),
    );
    const include = (source: string) => {
      const normalized = source.replace(/^\.\//, "");
      const candidates = Object.keys(output.sources).filter((key) =>
        key.endsWith(`/${normalized}`),
      );
      source =
        sourceKeys.get(normalized) ??
        (candidates.length === 1 ? candidates[0] : source);
      if (reachable.has(source)) return source;
      const entry = output.sources[source];
      if (!entry?.ast) throw new Error(`Missing source AST for ${source}`);
      reachable.add(source);
      walk(entry.ast, (node) => {
        if (node.nodeType === "ImportDirective") include(node.absolutePath);
      });
      return source;
    };
    const selected = new Map<string, Set<string>>();
    for (const [source, names] of roots) selected.set(include(source), names);
    const definitions: Definitions = new Map();
    const constants = new Map<number, Ast>();
    const getters: Ast[] = [];
    for (const [source, entry] of Object.entries(output.sources).filter(
      ([source]) => reachable.has(source),
    ) as [string, Ast][]) {
      const contracts = selected.get(source);
      const inherited = new Set<number>();
      for (const declaration of entry.ast.nodes)
        if (contracts?.has(declaration.name))
          for (const id of declaration.linearizedBaseContracts ?? [])
            inherited.add(id);
      for (const declaration of entry.ast.nodes) {
        if (
          contracts &&
          declaration.nodeType === "ContractDefinition" &&
          !contracts.has(declaration.name) &&
          !inherited.has(declaration.id)
        )
          continue;
        walk(declaration, (node) => {
          if (node.nodeType === "VariableDeclaration" && node.constant)
            constants.set(node.id, node.value);
          const getter =
            node.nodeType === "FunctionDefinition" &&
            node.returnParameters.parameters[0]?.storageLocation === "storage";
          if (getter) getters.push(node);
          if (["StructDefinition", "EnumDefinition"].includes(node.nodeType))
            definitions.set(node.id, {
              node,
              key: `${source}:${node.canonicalName ?? node.name}`,
            });
          if (
            getter ||
            (node.nodeType === "VariableDeclaration" &&
              node.constant &&
              /STORAGE.*(POSITION|SLOT)|^(POSITION|SLOT)$/.test(node.name))
          ) {
            const scope =
              declaration.nodeType === "ContractDefinition"
                ? declaration.name + "."
                : "";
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
        });
      }
    }
    for (const getter of getters) {
      const slot = storageSlot(getter, constants);
      if (!slot) continue;
      const id =
        getter.returnParameters.parameters[0].typeName.referencedDeclaration;
      const root = definitions.get(id)?.node;
      if (root?.nodeType !== "StructDefinition") continue;
      const key = "slot:" + slot;
      const fields = root.members.map(
        (m: Ast) => `${m.name}:${slotType(m.typeName, definitions)}`,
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
    const visit = (id: number, root = false) => {
      if (!root) nested.add(id);
      if (visited.has(id)) return;
      const def = definitions.get(id);
      if (!def) return;
      visited.add(id);
      for (const member of def.node.members)
        walk(member.typeName, (n) => {
          if (typeof n.referencedDeclaration === "number")
            visit(n.referencedDeclaration);
        });
    };
    for (const [id, { node }] of definitions)
      if (node.nodeType === "StructDefinition" && /Storage$/.test(node.name))
        visit(id, true);
    for (const id of visited) {
      const { node, key } = definitions.get(id)!;
      const value = {
        appendable: /Storage$/.test(node.name) && !nested.has(id),
        fields: node.members.map(
          (m: Ast) => `${m.name}:${m.typeDescriptions?.typeString ?? "enum"}`,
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
  return result;
}
export function assertStorageBaseline(
  storage: StorageSnapshot | undefined,
): asserts storage is StorageSnapshot {
  if (
    !storage?.structs ||
    !Object.keys(storage.structs).length ||
    !storage.bindings ||
    !Object.keys(storage.bindings).length
  )
    throw new Error(
      "Missing deployment storage baseline; verify and record the original compiled layout before upgrading",
    );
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
