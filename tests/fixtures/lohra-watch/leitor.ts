import { readProfileActivity, type ActivityReadOptions } from "../../../src/watch/reader.js";

process.on("message", (options: ActivityReadOptions) => {
  try {
    const { rss } = process.memoryUsage();
    process.send?.({ page: readProfileActivity(options), at: Date.now(), rss });
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : "falha de leitura" });
  }
});
