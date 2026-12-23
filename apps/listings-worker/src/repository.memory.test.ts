import { runRepositoryContract } from "./repository.contract";
import { createMemoryRepository } from "./repository";
import { DEFAULT_SEARCH } from "@house/contracts";

runRepositoryContract(
  "memory repository",
  async () => {
    const searchId = "00000000-0000-4000-8000-000000000001";
    const repo = createMemoryRepository({
      searches: [{ id: searchId, ...DEFAULT_SEARCH, minBeds: 1 }],
    });
    return { repo, searchId, search: { ...DEFAULT_SEARCH, minBeds: 1 } };
  },
  async () => {},
);
