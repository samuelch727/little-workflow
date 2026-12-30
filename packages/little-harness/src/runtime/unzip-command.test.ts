import { Bash, InMemoryFs } from "just-bash";
import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { unzipCommand, type UnzipCommandOptions } from "./unzip-command.js";

type File = {
  name: string | Uint8Array;
  data?: string | Uint8Array;
  stored?: boolean;
  method?: number;
  flags?: number;
  mode?: number;
  /** What the archive claims, where that isn't the truth. */
  size?: number;
  crc?: number;
  /** Puts the sizes and the offset in the 64-bit field. */
  zip64?: boolean;
};

const bytesOf = (value: string | Uint8Array) => typeof value === "string" ? Buffer.from(value) : Buffer.from(value);

function zipOf(files: readonly File[], prefix = ""): Buffer {
  const parts: Buffer[] = [Buffer.from(prefix)];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = bytesOf(file.name);
    const data = bytesOf(file.data ?? "");
    const packed = file.stored ? data : deflateRawSync(data);
    const method = file.method ?? (file.stored ? 0 : 8);
    const crc = file.crc ?? crc32(data);
    const size = file.size ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(name.length, 26);
    const extra = Buffer.alloc(file.zip64 ? 28 : 0);
    if (file.zip64) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(size), 4);
      extra.writeBigUInt64LE(BigInt(packed.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
    }
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt8(file.mode === undefined ? 0 : 3, 5);
    entry.writeUInt16LE(file.flags ?? 0, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE((8 << 11) | (5 << 5), 12);
    entry.writeUInt16LE(((2026 - 1980) << 9) | (12 << 5) | 30, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(file.zip64 ? 0xffffffff : packed.length, 20);
    entry.writeUInt32LE(file.zip64 ? 0xffffffff : size, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt16LE(extra.length, 30);
    entry.writeUInt32LE(((file.mode ?? 0) << 16) >>> 0, 38);
    entry.writeUInt32LE(file.zip64 ? 0xffffffff : offset, 42);
    parts.push(local, name, packed);
    directory.push(entry, name, extra);
    offset += local.length + name.length + packed.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, list, end]);
}

function shell(files: Record<string, Uint8Array | string>, options?: UnzipCommandOptions, limits?: { maxArchiveBytes?: number }) {
  return new Bash({
    fs: new InMemoryFs(files), cwd: "/work", customCommands: [unzipCommand(options)],
    ...(limits === undefined ? {} : { executionLimits: limits }),
  });
}

const DOCS = zipOf([
  { name: "report/", stored: true },
  { name: "report/summary.md", data: "# Summary\n" },
  { name: "report/data/2026.csv", data: "a,b\n1,2\n", stored: true },
  { name: "客戶名單.txt", data: "王小明\n" },
]);

describe("unzip", () => {
  it("unpacks an archive into a folder", async () => {
    const bash = shell({ "/work/docs.zip": DOCS });
    const result = await bash.exec("unzip docs.zip -d out");
    expect(result).toMatchObject({
      exitCode: 0, stderr: "",
      stdout: "Archive:  docs.zip\n  inflating: /work/out/report/summary.md\n extracting: /work/out/report/data/2026.csv\n  inflating: /work/out/客戶名單.txt\n",
    });
    expect((await bash.exec("cat out/report/summary.md out/report/data/2026.csv out/客戶名單.txt")).stdout).toBe("# Summary\na,b\n1,2\n王小明\n");
  });

  it("lists, names and prints without writing", async () => {
    const bash = shell({ "/work/docs.zip": DOCS });
    expect((await bash.exec("unzip -l docs")).stdout).toBe(
      "Archive:  docs\n  Length      Date    Time    Name\n---------  ---------- -----   ----\n" +
      "        0  2026-12-30 08:05   report/\n       10  2026-12-30 08:05   report/summary.md\n        8  2026-12-30 08:05   report/data/2026.csv\n       10  2026-12-30 08:05   客戶名單.txt\n" +
      "---------                     -------\n       28                     4 files\n");
    expect((await bash.exec("unzip -Z1 docs.zip '*.csv' | wc -l")).stdout.trim()).toBe("1");
    expect((await bash.exec("unzip -p docs.zip '客戶*' | grep 王")).stdout).toBe("王小明\n");
    expect((await bash.exec("ls")).stdout).toBe("docs.zip\n");
  });

  it("prints bytes unchanged", async () => {
    const binary = Uint8Array.from({ length: 256 }, (_, index) => index);
    const bash = shell({ "/work/a.zip": zipOf([{ name: "a.bin", data: binary }]) });
    await bash.exec("unzip -p a.zip a.bin > a.bin");
    expect(await bash.fs.readFileBuffer("/work/a.bin")).toEqual(binary);
  });

  it("chooses files by pattern, leaves some out, and says when one matches nothing", async () => {
    const bash = shell({ "/work/docs.zip": DOCS });
    expect((await bash.exec("unzip -Z1 docs.zip 'report/*' -x '*.csv' 'report/'")).stdout).toBe("report/summary.md\n");
    expect(await bash.exec("unzip docs.zip missing.txt")).toMatchObject({ exitCode: 11, stderr: "caution: filename not matched:  missing.txt\n" });
    expect((await bash.exec("unzip -Z1 -C docs.zip 'REPORT/[!d]*.MD'")).stdout).toBe("report/summary.md\n");
    await bash.exec("unzip -qj docs.zip '*.csv'");
    expect((await bash.exec("cat 2026.csv")).stdout).toBe("a,b\n1,2\n");
  });

  it("keeps files that exist unless it may replace them", async () => {
    const bash = shell({ "/work/docs.zip": DOCS, "/work/report/summary.md": "mine" });
    expect(await bash.exec("unzip -q docs.zip")).toMatchObject({
      exitCode: 1, stderr: "report/summary.md: skipped, /work/report/summary.md exists. Use -o to replace it.\n",
    });
    expect((await bash.exec("cat report/summary.md")).stdout).toBe("mine");
    expect(await bash.exec("unzip -qn docs.zip")).toMatchObject({ exitCode: 0, stderr: "" });
    expect(await bash.exec("unzip -qo docs.zip && cat report/summary.md")).toMatchObject({ exitCode: 0, stdout: "# Summary\n" });
  });

  it("never writes outside the folder", async () => {
    const bash = shell({
      "/work/evil.zip": zipOf([
        { name: "../../etc/passwd", data: "x" }, { name: "/abs.txt", data: "y" }, { name: "..\\win.txt", data: "z" },
        { name: "link", data: "/etc", mode: 0o120777 }, { name: "..", data: "w" },
      ]),
    });
    const result = await bash.exec("unzip evil.zip -d out");
    expect(result.stderr).toBe("link: skipped, it is a symbolic link\n..: skipped, it has no usable name\n");
    expect((await bash.exec("find / -newer /nothing 2>/dev/null; find /work -type f | sort")).stdout).toBe(
      "/work/evil.zip\n/work/out/abs.txt\n/work/out/etc/passwd\n/work/out/win.txt\n");
  });

  it("reads names that aren't UTF-8 with the encoding it's told", async () => {
    // 報價.txt in Big5, as Windows in Taiwan writes it.
    const bash = shell({ "/work/tw.zip": zipOf([{ name: Uint8Array.of(0xb3, 0xf8, 0xbb, 0xf9, 0x2e, 0x74, 0x78, 0x74), data: "NT$100" }]) });
    expect(await bash.exec("unzip -Z1 tw.zip")).toMatchObject({ stdout: "│°╗∙.txt\n", stderr: expect.stringContaining("-O big5") });
    expect(await bash.exec("unzip -q -O big5 tw.zip && cat 報價.txt")).toMatchObject({ stdout: "NT$100", stderr: "" });
    expect((await bash.exec("unzip -Z1 -O cp950 tw.zip")).stdout).toBe("報價.txt\n");
    expect(await bash.exec("unzip -l -O klingon tw.zip")).toMatchObject({ exitCode: 9, stderr: expect.stringContaining("klingon") });
  });

  it("reads 64-bit sizes, and an archive behind another program's bytes", async () => {
    const bash = shell({
      "/work/big.zip": zipOf([{ name: "a.txt", data: "one", zip64: true }, { name: "b.txt", data: "two", zip64: true }]),
      "/work/self.exe": zipOf([{ name: "a.txt", data: "one" }], "MZ some program"),
    });
    expect((await bash.exec("unzip -p big.zip b.txt; unzip -p self.exe")).stdout).toBe("twoone");
  });

  it("says why a file can't be unpacked, and unpacks the others", async () => {
    const bash = shell({
      "/work/mixed.zip": zipOf([
        { name: "locked.txt", data: "x", flags: 1 }, { name: "odd.txt", data: "x", method: 14 },
        { name: "broken.txt", data: "abc", crc: 1 }, { name: "liar.txt", data: "a".repeat(5000), size: 1 }, { name: "good.txt", data: "fine" },
      ]),
      "/work/not.zip": "hello",
      "/work/cut.zip": DOCS.subarray(0, DOCS.length - 40),
    }, { maxFileBytes: 1000 });
    expect(await bash.exec("unzip mixed.zip")).toMatchObject({
      exitCode: 81,
      stdout: "Archive:  mixed.zip\n  inflating: /work/good.txt\n",
      stderr: "locked.txt: skipped, it needs a password, and this unzip can't open files with one\n" +
        "odd.txt: skipped, it is packed with method 14, which this unzip can't read\n" +
        "broken.txt: can't be unpacked: its checksum doesn't match, so the archive is damaged\n" +
        "liar.txt: can't be unpacked: it is larger than the 1000 bytes this shell can unpack in one file\n",
    });
    expect(await bash.exec("unzip -t mixed.zip good.txt")).toMatchObject({ exitCode: 0, stdout: "    testing: good.txt   OK\nNo errors detected in mixed.zip.\n" });
    for (const name of ["not.zip", "cut.zip"]) {
      expect(await bash.exec(`unzip ${name}`)).toMatchObject({ exitCode: 9, stderr: `unzip: cannot open ${name}: it isn't a zip file, or it is cut off\n` });
    }
    expect(await bash.exec("unzip gone")).toMatchObject({ exitCode: 9, stderr: "unzip: cannot find or open gone, gone.zip or gone.ZIP.\n" });
  });

  it("holds the shell's limit on everything it unpacks", async () => {
    const bash = shell({ "/work/bomb.zip": zipOf([{ name: "a", data: "a".repeat(900) }, { name: "b", data: "b".repeat(900) }]) }, {}, { maxArchiveBytes: 1000 });
    expect(await bash.exec("unzip -q bomb.zip")).toMatchObject({ exitCode: 3, stderr: expect.stringMatching(/^b: can't be unpacked: it is larger/u) });
  });

  it("reads a stored archive in parts", async () => {
    const files = Array.from({ length: 50 }, (_, index) => ({ name: `f${index}.txt`, data: `file ${index}` }));
    const archive = zipOf([...files, { name: "large.bin", data: Buffer.alloc(3 * 1024 * 1024, 7), stored: true }]);
    const reads: number[] = [];
    const bash = shell({ "/work/remote.zip": "the shell must not read this" }, {
      openRanges: async (path) => path !== "/work/remote.zip" ? undefined : {
        size: archive.length,
        read: async (offset, length) => {
          reads.push(length);
          return archive.subarray(offset, offset + length);
        },
      },
    });
    expect((await bash.exec("unzip -q remote.zip 'f*' && cat f49.txt && ls | wc -l")).stdout).toMatch(/^file 49\s*51\n$/u);
    // The end, the list of files, and one part that holds all fifty.
    expect(reads).toHaveLength(3);
    expect(Math.max(...reads)).toBeLessThanOrEqual(1024 * 1024);
  });

  it("explains itself", async () => {
    const bash = shell({});
    expect((await bash.exec("unzip")).stdout).toContain("Usage: unzip");
    expect(await bash.exec("unzip --frob a.zip")).toMatchObject({ exitCode: 10 });
    expect(await bash.exec("unzip -P secret a.zip")).toMatchObject({ exitCode: 10, stderr: "unzip: it can't open files with a password\n" });
  });
});
