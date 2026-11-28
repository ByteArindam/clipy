import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readWavInfo } from "../src/audio.js";
import { transcribeLocal } from "../src/local.js";
import { modelStatus } from "../src/models.js";
import { tempDir, writeTestWav } from "./helpers.js";

describe("local transcription crash recovery", () => {
  let root: string;
  let engine: string;
  let modelRoot: string;

  beforeEach(() => {
    root = tempDir("clipy-recovery-");
    modelRoot = join(root, "models");

    const modelDir = join(modelRoot, "english-fast");
    mkdirSync(modelDir, { recursive: true });

    writeFileSync(join(modelDir, "model.int8.onnx"), "fake model");
    writeFileSync(join(modelDir, "tokens.txt"), "a 0\n");
    writeFileSync(
      join(modelDir, ".installed.json"),
      JSON.stringify({
        version: "parakeet-tdt-ctc-110m-en-int8-1",
      }),
    );

    expect(modelStatus("english-fast", modelRoot).installed).toBe(true);

    engine = join(root, "fake-engine.cjs");

    copyFileSync(
      fileURLToPath(new URL("./fixtures/fake-engine.cjs", import.meta.url)),
      engine,
    );
  });

  afterEach(() => {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
  });

  async function setup(mode: string) {
    writeFileSync(join(root, "mode.txt"), mode);

    const wavPath = writeTestWav(600, root);
    const progress: number[] = [];

    return {
      wavPath,
      info: await readWavInfo(wavPath),
      silences: async () => [],
      onProgress: (fraction: number) => progress.push(fraction),
      progress,
    };
  }

  function countEvents(event: string): number {
    return readFileSync(join(root, "events.log"), "utf8")
      .split(/\r?\n/)
      .filter(line => line === event).length;
  }

  it("recovers from one crash and preserves the other pieces", async () => {
    const input = await setup("crash-once");

    const progressBeforeRestart: number[] = [];

    const result = await transcribeLocal(
      {
        ...input,
        onProgress: (fraction) => {
          input.onProgress(fraction);

          // Observe progress after the crash but before the
          // replacement worker starts processing other pieces.
          if (
            countEvents("start") === 1 &&
            countEvents("crash") === 1
          ) {
            progressBeforeRestart.push(fraction);
          }
        },
      },
      "english-fast",
      modelRoot,
      engine,
    );

    expect(progressBeforeRestart).toContain(0.4);

    expect(result.engine).toBe("local:english-fast");
    expect(result.language).toBe("en");

    expect(result.gaps).toEqual([
      {
        startMs: 130000,
        endMs: 260000,
        reason: "the local model could not transcribe this part",
      },
    ]);

    expect(result.segments.map(s => s.text)).toEqual([
      "piece 1",
      "piece 3",
      "piece 4",
      "piece 5",
    ]);

    expect(result.segments.map(s => s.startMs)).toEqual([
      3000,
      260500,
      390500,
      520500,
    ]);

    // Confirm the replacement worker resumes the remaining pieces.
    expect(
      readFileSync(join(root, "events.log"), "utf8")
        .trim()
        .split(/\r?\n/),
    ).toEqual([
      "start",
      "decode", "success",
      "decode", "crash",
      "start",
      "decode", "success",
      "decode", "success",
      "decode", "success",
    ]);

    expect(countEvents("start")).toBe(2);
    expect(countEvents("decode")).toBe(5);
    expect(countEvents("crash")).toBe(1);
    expect(countEvents("success")).toBe(4);

    // Every processed piece, including the failed one,
    // contributes to transcription progress.
    expect(input.progress).toEqual(
      expect.arrayContaining([0.2, 0.4, 0.6, 0.8, 1]),
    );
    expect(input.progress.at(-1)).toBe(1);

    expect(input.progress.every((value, index) =>
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 1 &&
      (index === 0 || value >= input.progress[index - 1])
    )).toBe(true);
  }, 15000);

  it("rejects when every audio piece crashes", async () => {
    const input = await setup("always-crash");

    await expect(
      transcribeLocal(input, "english-fast", modelRoot, engine),
    ).rejects.toThrow(
      "Local transcription failed on every part of this recording.",
    );

    expect(countEvents("start")).toBe(5);
    expect(countEvents("decode")).toBe(5);
    expect(countEvents("crash")).toBe(5);
    expect(countEvents("success")).toBe(0);
  }, 15000);

  it("reports model initialization errors clearly", async () => {
    const input = await setup("throw-on-load");

    await expect(
      transcribeLocal(input, "english-fast", modelRoot, engine),
    ).rejects.toThrow(
      "Local transcription failed: the speech model could not be loaded: Fake model initialization failure",
    );

    expect(countEvents("start")).toBe(1);
    expect(countEvents("decode")).toBe(0);
  }, 15000);

  it("gives up after three workers die during initialization", async () => {
    const input = await setup("die-on-load");

    const error = await transcribeLocal(
      input, "english-fast", modelRoot, engine,
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    // Validate the restart budget independently of the error message.
    expect(countEvents("start")).toBe(3);
    expect(countEvents("decode")).toBe(0);

    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty(
      "message",
      "Local transcription failed on every part of this recording.",
    );
  }, 15000);
});
