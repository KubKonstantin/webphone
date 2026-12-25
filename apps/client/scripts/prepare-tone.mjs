import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

const revision = "106f3b0b32a9e107eb613312e4ebc61ff3d53926";
const expected = "707e4a282d5036304a0b8603ad83945840c3075f53c49911ef88c19bcc5a7d52";
const file = new URL("../public/t-one-106f3b0.onnx", import.meta.url);

async function matches(path) {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex") === expected;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

if (!await matches(file)) {
  const tmp = new URL(file.href + "." + process.pid + ".tmp");
  try {
    console.log("Downloading T-one (144 MB)...");
    const response = await fetch("https://huggingface.co/t-tech/T-one/resolve/" + revision + "/model.onnx", {
      signal: AbortSignal.timeout(300000)
    });
    if (!response.ok || !response.body) throw new Error("T-one download failed: " + response.status);
    await pipeline(response.body, createWriteStream(tmp));
    if (!await matches(tmp)) throw new Error("Invalid T-one SHA-256");
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}
