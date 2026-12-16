import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { AdminService } from "./admin.service";

test("封面与预览串行处理，预览失败或图片损坏不阻塞下一项", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "media-cover-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(process, "cwd", () => root);
  const input = join(root, "fixture");
  await writeFile(input, "invalid image");
  const commands: string[][] = [];
  let active = 0;
  let peak = 0;
  t.mock.method(childProcess, "spawn", (_command: string, args: string[]) => {
    commands.push(args);
    peak = Math.max(peak, ++active);
    const child = new EventEmitter();
    const output = args.at(-1)!;
    setImmediate(() => {
      writeFileSync(output, "fixture");
      active--;
      child.emit("close", output.endsWith("first.jpg.preview.tmp.mp4") ? 1 : 0);
    });
    return child;
  });
  const service = Object.assign(Object.create(AdminService.prototype), {
    config: { get: () => "ffmpeg" },
    logger: { warn: () => {} },
  });
  const [first, , last] = await Promise.all([
    service.createCover(input, "video/mp4", "first"),
    assert.rejects(service.createCover(input, "image/png", "broken"), /unsupported image format/i),
    service.createCover(input, "video/mp4", "last"),
  ]);
  assert.equal(peak, 1);
  assert.deepEqual(commands.map((args) => basename(args.at(-1)!)), [
    "first.jpg", "first.jpg.preview.tmp.mp4", "last.jpg", "last.jpg.preview.tmp.mp4",
  ]);
  assert.ok(existsSync(first.path));
  assert.ok(!existsSync(`${first.path}.preview.tmp.mp4`));
  assert.ok(!existsSync(`${first.path}.preview.mp4`));
  assert.ok(existsSync(`${last.path}.preview.mp4`));
  for (const args of commands) {
    const inputIndex = args.indexOf("-i");
    assert.ok(inputIndex > 0);
    for (const part of [args.slice(0, inputIndex), args.slice(inputIndex + 2)]) {
      assert.equal(part[part.indexOf("-threads") + 1], "1");
    }
    assert.equal(args[args.indexOf("-filter_threads") + 1], "1");
    assert.equal(args[args.indexOf("-loglevel") + 1], "error");
  }
});
