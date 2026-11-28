const fs = require("node:fs");
const path = require("node:path");

const mode = fs.readFileSync(
  path.join(__dirname, "mode.txt"), "utf8"
).trim();

const logFile = path.join(__dirname, "events.log");

function record(event) {
  fs.appendFileSync(logFile, event + "\n");

  return fs.readFileSync(logFile, "utf8")
    .split("\n")
    .filter(line => line === event).length;
}

module.exports = {
  OfflineRecognizer: {
    async createAsync() {
      const starts = record("start");

      if (mode === "throw-on-load") {
        throw new Error("Fake model initialization failure");
      }

      if (mode === "die-on-load") {
        // Bound the test even if the production restart limit breaks.
        if (starts > 3) {
          throw new Error("Unexpected fourth worker");
        }

        process.exit(1);
      }

      return {
        createStream() {
          return {
            acceptWaveform() {}
          };
        },

        async decodeAsync() {
          const attempt = record("decode");

          if (
            mode === "always-crash" ||
            (mode === "crash-once" && attempt === 2)
          ) {
            record("crash");
            process.exit(1);
          }

          record("success");

          return {
            text: `piece ${attempt}`,
            tokens: [` piece ${attempt}`],
            timestamps: [3],
            lang: "en"
          };
        }
      };
    }
  }
};
