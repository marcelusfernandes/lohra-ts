import { readProfileActivity, type ActivityReadOptions } from "../../../src/watch/reader.js";

process.on("message", (options: ActivityReadOptions & { time?: number }) => {
  try {
    const { rss } = process.memoryUsage();
    const { time } = options;
    const page = readProfileActivity(
      time === undefined ? options : { ...options, now: () => time },
    );
    process.send?.({ page, at: Date.now(), rss });
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : "falha de leitura" });
  }
});
