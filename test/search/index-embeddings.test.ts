import { describe, expect, it, vi } from "vitest";
import { ok } from "../../src/frontmatter/types.js";
import type { EmbeddingProvider } from "../../src/search/embedding-provider.js";
import { embedForIndex } from "../../src/search/index-embeddings.js";

function provider(embed: EmbeddingProvider["embed"]): EmbeddingProvider {
  return { id: "shared-model", dim: 1, warm: async () => ok(undefined), embed };
}

describe("pending index embeddings", () => {
  it("deduplicates a shared hash within one provider and restores input order", async () => {
    const embed = vi.fn(async (texts: string[]) =>
      ok(texts.map((s) => new Float32Array([s.length]))),
    );
    const one = provider(embed);
    const other = provider(async () => ok([new Float32Array([9])]));
    const [a, b, c] = await Promise.all([
      embedForIndex(one, ["p", "q"], ["AA", "B"]),
      embedForIndex(one, ["q", "p"], ["B", "AA"]),
      embedForIndex(other, ["p"], ["AA"]),
    ]);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed).toHaveBeenCalledWith(["AA", "B"]);
    expect(a).toEqual(ok([new Float32Array([2]), new Float32Array([1])]));
    expect(b).toEqual(ok([new Float32Array([1]), new Float32Array([2])]));
    expect(c).toEqual(ok([new Float32Array([9])]));
  });

  it("releases all waiters and retries after a throw or an invalid vector", async () => {
    const embed = vi
      .fn<EmbeddingProvider["embed"]>()
      .mockRejectedValueOnce(new Error("interrupted"))
      .mockResolvedValueOnce(ok([new Float32Array(2)]))
      .mockResolvedValueOnce(ok([new Float32Array([1])]));
    const p = provider(embed);
    const request = () => embedForIndex(p, ["p"], ["A"]);
    for (const result of await Promise.all([request(), request()])) {
      expect(result).toMatchObject({ ok: false, error: { message: "interrupted" } });
    }
    expect(await request()).toMatchObject({
      ok: false,
      error: { message: "invalid embedding dimension" },
    });
    expect(await request()).toEqual(ok([new Float32Array([1])]));
    expect(embed).toHaveBeenCalledTimes(3);
  });
});
