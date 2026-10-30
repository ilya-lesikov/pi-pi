import { describe, expect, it } from "vitest";
import { editsThroughShell, registerBashEditNudge } from "./bash-edit-nudge.js";

function nudge() {
  let handler: (event: any) => Promise<any> = async () => undefined;
  registerBashEditNudge({ on: (name: string, fn: any) => { if (name === "tool_result") handler = fn; } } as any);
  return (command: string, extra: Record<string, unknown> = {}) => handler({ toolName: "bash", input: { command }, content: [{ type: "text", text: "ok" }], isError: false, ...extra });
}

describe("editsThroughShell", () => {
  it("recognises in-place edits and python scripts that write files", () => {
    expect(editsThroughShell("sed -i 's/a/b/' pkg/x.go")).toBe(true);
    expect(editsThroughShell("sed -i.bak -e 's/a/b/' x")).toBe(true);
    expect(editsThroughShell("sed --in-place 's/a/b/' x")).toBe(true);
    expect(editsThroughShell("perl -pi -e 's/a/b/' x")).toBe(true);
    expect(editsThroughShell("perl -pi.bak -e 's/a/b/' x")).toBe(true);
    expect(editsThroughShell("sed -i'' 's/a/b/' x")).toBe(true);
    expect(editsThroughShell("cd pkg && sed -i 's/a/b/' x.go")).toBe(true);
    expect(editsThroughShell("rg -l foo | xargs sed -i 's/a/b/'")).toBe(true);
    expect(editsThroughShell("python3 - <<'EOF'\np='a.go'\ns=open(p).read()\nopen(p,'w').write(s)\nEOF")).toBe(true);
    expect(editsThroughShell("python3 -c \"import pathlib; pathlib.Path('a').write_text('x')\"")).toBe(true);
  });

  it("leaves reads, generators and other commands alone", () => {
    expect(editsThroughShell("sed -n 1,40p pkg/x.go")).toBe(false);
    expect(editsThroughShell("grep -rn sed -i docs")).toBe(false);
    expect(editsThroughShell("python3 -c 'print(open(\"a\").read())'")).toBe(false);
    expect(editsThroughShell("python3 -c 'import sys; sys.stdout.write(\"x\")'")).toBe(false);
    expect(editsThroughShell("go generate ./... && task format")).toBe(false);
    expect(editsThroughShell("perl -Ilib t/x.t")).toBe(false);
    expect(editsThroughShell("perl -MList::Util=sum -e 1")).toBe(false);
    expect(editsThroughShell("cat > /tmp/x.md <<'EOF'\nbody\nEOF")).toBe(false);
  });
});

describe("registerBashEditNudge", () => {
  it("appends the reminder to the first shell edits, then only now and then", async () => {
    const run = nudge();
    const nudged: boolean[] = [];
    for (let i = 0; i < 14; i++) nudged.push((await run("sed -i 's/a/b/' x"))?.content.at(-1).text.includes("use `edit`") ?? false);
    expect(nudged).toEqual([true, true, false, false, false, false, false, false, false, false, false, true, false, false]);
  });

  it("keeps the command's own output and skips failures, reads and other tools", async () => {
    const run = nudge();
    const result = await run("sed -i 's/a/b/' x");
    expect(result.content[0]).toEqual({ type: "text", text: "ok" });
    expect(await run("sed -i 's/a/b/' x", { isError: true })).toBeUndefined();
    expect(await run("sed -n 1p x")).toBeUndefined();
    expect(await run("sed -i 's/a/b/' x", { toolName: "read" })).toBeUndefined();
  });
});
