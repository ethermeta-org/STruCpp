// SPDX-License-Identifier: GPL-3.0-only
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compile, parse } from "../../src/index.js";
import { hasGpp, createPCH, compileAndRunStandalone } from "./test-helpers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;

function runProgram(
  tempDir: string,
  pchPath: string,
  source: string,
  name: string,
): string {
  const result = compile(source);
  if (!result.success) {
    throw new Error(
      result.errors.map((e) => `${e.line}: ${e.message}`).join("\n"),
    );
  }
  return compileAndRunStandalone({
    tempDir,
    pchPath,
    headerCode: result.headerCode,
    cppCode: result.cppCode,
    testName: name,
    mainCode: `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  std::printf("%lld\\n", (long long)p.RESULT.get());
  return 0;
}`,
  });
}

describe("CODESYS dialect extensions", () => {
  it("parses and analyzes postfix typed ENUM with optional qualified default", () => {
    const src = `
{attribute 'qualified_only'}
{attribute 'strict'}
TYPE E_State :
(
  Idle := 0,
  Run := 1,
  Fault := 2
) INT := E_State.Idle;
END_TYPE

PROGRAM P
VAR
  st : E_State;
END_VAR
st := E_State.Run;
END_PROGRAM
`;
    const parsed = parse(src);
    expect(parsed.errors).toEqual([]);
    const res = compile(src);
    expect(res.errors).toEqual([]);
    expect(res.headerCode).toContain("enum class E_STATE : INT_t");
    expect(res.cppCode).toContain("E_STATE::IDLE");
  });

  it("rejects unqualified access to {attribute 'qualified_only'} enum members", () => {
    const srcBody = `
{attribute 'qualified_only'}
TYPE E_State : (Idle := 0, Run := 1) INT;
END_TYPE

PROGRAM P
VAR
  st : E_State;
END_VAR
st := Run;
END_PROGRAM
`;
    const resBody = compile(srcBody);
    expect(resBody.success).toBe(false);
    expect(
      resBody.errors.some(
        (e) =>
          e.message.includes("qualified_only") &&
          e.message.toUpperCase().includes("E_STATE.RUN"),
      ),
    ).toBe(true);

    const srcInit = `
{attribute 'qualified_only'}
TYPE E_State : (Idle := 0, Run := 1) INT;
END_TYPE

PROGRAM P
VAR
  st : E_State := Idle;
END_VAR
END_PROGRAM
`;
    const resInit = compile(srcInit);
    expect(resInit.success).toBe(false);
    expect(
      resInit.errors.some(
        (e) =>
          e.message.includes("qualified_only") &&
          e.message.toUpperCase().includes("E_STATE.IDLE"),
      ),
    ).toBe(true);
  });

  it("rejects UNION types with a clear unsupported diagnostic", () => {
    const src = `
TYPE U_WordBytes :
UNION
  w : WORD;
  b : ARRAY[0..1] OF BYTE;
END_UNION
END_TYPE
PROGRAM P
VAR
  u : U_WordBytes;
END_VAR
END_PROGRAM
`;
    const res = compile(src);
    expect(res.success).toBe(false);
    expect(res.errors.some((e) => e.message.includes("UNION type") && e.message.includes("not supported"))).toBe(true);
  });

  it("validates {attribute 'call_after_init'} cannot be abstract or require mandatory inputs", () => {
    const src = `
FUNCTION_BLOCK FB_Bad
{attribute 'call_after_init'}
METHOD Init : BOOL
VAR_INPUT req : INT; END_VAR
  Init := TRUE;
END_METHOD
END_FUNCTION_BLOCK
PROGRAM P END_PROGRAM
`;
    const res = compile(src);
    expect(res.success).toBe(false);
    expect(res.errors.some((e) => e.message.includes("call_after_init"))).toBe(true);
  });
});

describeIfGpp("CODESYS runtime C++ execution: call_after_init and VAR_STAT", () => {
  let tempDir: string;
  let pchPath: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-dialect-"));
    pchPath = createPCH(tempDir);
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("runs {attribute 'call_after_init'} automatically during FB construction", () => {
    const src = `
FUNCTION_BLOCK FB_Auto
VAR_OUTPUT
  READY : BOOL;
  CODE : DINT;
END_VAR
{attribute 'call_after_init'}
METHOD AfterInit : BOOL
VAR_INPUT
  seed : DINT := 42;
END_VAR
  READY := TRUE;
  CODE := seed;
  AfterInit := TRUE;
END_METHOD
END_FUNCTION_BLOCK

PROGRAM P
VAR
  fb : FB_Auto;
  RESULT : DINT;
END_VAR
IF fb.READY THEN
  RESULT := fb.CODE;
ELSE
  RESULT := -1;
END_IF;
END_PROGRAM
`;
    const out = runProgram(tempDir, pchPath, src, "call_after_init");
    expect(out.trim()).toBe("42");
  });

  it("shares VAR_STAT state across FB instances, methods, and functions", () => {
    const src = `
FUNCTION NextSeq : DINT
VAR_STAT
  seq : DINT := 10;
END_VAR
  seq := seq + 1;
  NextSeq := seq;
END_FUNCTION

FUNCTION_BLOCK FB_Counter
VAR_STAT
  sharedFb : DINT := 100;
END_VAR
METHOD Step : DINT
VAR_STAT
  sharedMethod : DINT := 0;
END_VAR
VAR_INST
  perInst : DINT := 0;
END_VAR
  sharedMethod := sharedMethod + 1;
  perInst := perInst + 10;
  Step := sharedMethod + perInst;
END_METHOD
  sharedFb := sharedFb + 1;
END_FUNCTION_BLOCK

PROGRAM P
VAR_STAT
  progStat : DINT := 5;
END_VAR
VAR
  a, b : FB_Counter;
  r1, r2, s1, s2, f1 : DINT;
  RESULT : DINT;
END_VAR
a();
b();
r1 := a.Step();
r2 := b.Step();
f1 := NextSeq();
progStat := progStat + 1;
(* a() + b() => sharedFb=102; r1=11, r2=12; f1=11; progStat=6 *)
RESULT := a.sharedFb + r1 + r2 + f1 + progStat;
END_PROGRAM
`;
    const out = runProgram(tempDir, pchPath, src, "var_stat");
    expect(out.trim()).toBe("142");
  });
});

describe("CLI CODESYS import & bundled library shadowing", () => {
  it("rejects .compiled-library cleanly", () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-compiled-lib-"));
    try {
      const compiled = path.join(td, "Closed.compiled-library");
      fs.writeFileSync(compiled, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      const proc = spawnSync(
        "node",
        ["dist/node/cli.js", "--import-lib", compiled, "--lib-name", "Closed", "-o", td],
        { encoding: "utf-8" },
      );
      expect(proc.status).not.toBe(0);
      expect(proc.stderr).toContain(".compiled-library");
    } finally {
      fs.rmSync(td, { recursive: true, force: true });
    }
  });

  it("extracts AIN.st sources via --extract-sources and suppresses bundled libs when Standard/Util present", () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-shadow-"));
    try {
      // Build a minimal Standard library with CODESYS CTU(RESET) pin and verify bundled iec-standard-fb is shadowed
      const stdSrcDir = path.join(td, "std_src");
      const stdLibDir = path.join(td, "std_lib");
      fs.mkdirSync(stdSrcDir, { recursive: true });
      fs.mkdirSync(stdLibDir, { recursive: true });
      fs.writeFileSync(
        path.join(stdSrcDir, "ctu.st"),
        `FUNCTION_BLOCK CTU
VAR_INPUT CU : BOOL; RESET : BOOL; PV : WORD; END_VAR
VAR_OUTPUT Q : BOOL; CV : WORD; END_VAR
IF RESET THEN CV := 0; ELSIF CU THEN CV := CV + 1; END_IF;
Q := CV >= PV;
END_FUNCTION_BLOCK

FUNCTION HelperBit : DWORD
VAR_INPUT
  X : DWORD;
END_VAR
VAR
  LOCAL_MASK : DWORD;
END_VAR
  LOCAL_MASK := 16#0001;
  HelperBit := X OR LOCAL_MASK;
END_FUNCTION
`,
      );
      execFileSync(
        "node",
        [
          "dist/node/cli.js",
          "--compile-lib",
          stdSrcDir,
          "--lib-name",
          "Standard",
          "--lib-namespace",
          "Standard",
          "-o",
          stdLibDir,
        ],
        { encoding: "utf-8" },
      );
      const userSt = path.join(td, "use_std.st");
      fs.writeFileSync(
        userSt,
        `PROGRAM P
VAR
  c1 : CTU;
  c2 : Standard.CTU;
  dw : DWORD;
END_VAR
c1(CU := TRUE, RESET := FALSE, PV := 2);
c2(CU := TRUE, RESET := FALSE, PV := 3);
dw := HelperBit(X := 16#0);
END_PROGRAM
`,
      );
      const proc = spawnSync(
        "node",
        ["dist/node/cli.js", userSt, "-L", stdLibDir, "-o", path.join(td, "use_std.cpp")],
        { encoding: "utf-8" },
      );
      expect(proc.status).toBe(0);

      // Extract oscat AIN + check --extract-sources writes .st files even if whole lib has unmet deps
      const extDir = path.join(td, "extracted_sources");
      spawnSync(
        "node",
        [
          "dist/node/cli.js",
          "--import-lib",
          "libs/sources/oscat-basic/oscat_basic_335.library",
          "--lib-name",
          "oscat_src_test",
          "--extract-sources",
          extDir,
          "-o",
          path.join(td, "out"),
        ],
        { encoding: "utf-8", timeout: 120000 },
      );
      expect(fs.existsSync(path.join(extDir, "AIN.st"))).toBe(true);
    } finally {
      fs.rmSync(td, { recursive: true, force: true });
    }
  });
});
