import type { DiamondConfig } from "../scripts/libraries/types.js";

export const customNFTConfig = {
  name: "CustomNFTDiamond",
  facets: [
    "DiamondUpgradeFacet",
    "DiamondInspectFacet",
    "OwnerDataFacet",
    "OwnerTransferFacet",
    "OwnerRenounceFacet",
    "ERC165Facet",
    "ERC721TransferFacet",
    "ERC721DataFacet",
    "ERC721MetadataFacet",
    "ERC721ApproveFacet",
    "ERC721BurnFacet",
    "CustomNFTFacet",
  ],
  migration: {
    facetName: "CustomNFTMigrationFacet",
    args: [],
  },
} as const satisfies DiamondConfig;
