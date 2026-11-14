/**
 * `-L` consumption of a library enumeration member, a library struct
 * returned by a function, and a field of that call.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compile } from "../../src/index.js";
import { compileStlib } from "../../src/library/library-compiler.js";
import { hasGpp, createPCH, compileAndRunStandalone } from "./test-helpers.js";

const LIB_MAJOR = 5;
const LIB_MINOR = 0;
const TIME_OUT_ORDINAL = 1;
const DORMANT_ORDINAL = 1;
const BOOL_TRUE = 1;

const LIB_SOURCE = `
VAR_GLOBAL CONSTANT
  FIX_MAJOR : UINT := ${LIB_MAJOR};
END_VAR

TYPE ERROR : INT (
  NO_ERROR := 0,
  TIME_OUT := ${TIME_OUT_ORDINAL}
);
END_TYPE

TYPE STATE : INT (
  DORMANT := ${DORMANT_ORDINAL}
);
END_TYPE

TYPE VERSION : STRUCT
  uiMajor : UINT;
  uiMinor : UINT;
END_STRUCT
END_TYPE

TYPE OTHER : STRUCT
  uiMajor : UINT;
  uiMinor : UINT;
END_STRUCT
END_TYPE

FUNCTION GetLibVersion : VERSION
  GetLibVersion.uiMajor := FIX_MAJOR;
  GetLibVersion.uiMinor := ${LIB_MINOR};
END_FUNCTION

FUNCTION GetOther : OTHER
  GetOther.uiMajor := ${LIB_MINOR};
  GetOther.uiMinor := ${LIB_MINOR};
END_FUNCTION

TYPE STATUS : ERROR;
END_TYPE

TYPE WRAP : STRUCT
  code : ERROR;
END_STRUCT
END_TYPE

TYPE BOX : STRUCT
  version : VERSION;
END_STRUCT
END_TYPE

FUNCTION GetWrap : WRAP
  GetWrap.code := ERROR.TIME_OUT;
END_FUNCTION

FUNCTION GetBox : BOX
  GetBox.version.uiMajor := FIX_MAJOR;
END_FUNCTION

FUNCTION_BLOCK Reader
METHOD Get : VERSION
  Get.uiMajor := FIX_MAJOR;
  Get.uiMinor := ${LIB_MINOR};
END_METHOD
END_FUNCTION_BLOCK
`;

const CONSUMER = `
PROGRAM Main
  VAR
    err : CBML.ERROR;
    state : CBML.STATE;
    ver : CBML.VERSION;
    major : UINT;
    minor : UINT;
    timeout_match : BOOL;
    dormant_match : BOOL;
  END_VAR
  err := CBML.ERROR.TIME_OUT;
  state := CBML.STATE.DORMANT;
  timeout_match := err = CBML.ERROR.TIME_OUT;
  dormant_match := state = CBML.STATE.DORMANT;
  ver := CBML.GetLibVersion();
  major := CBML.GetLibVersion().uiMajor;
  minor := ver.uiMinor;
END_PROGRAM
`;

const SAME_UNIT = `
TYPE ERROR : INT (
  TIME_OUT := ${TIME_OUT_ORDINAL}
);
END_TYPE

TYPE VERSION : STRUCT
  uiMajor : UINT;
END_STRUCT
END_TYPE

FUNCTION GetLibVersion : VERSION
  GetLibVersion.uiMajor := ${LIB_MAJOR};
END_FUNCTION

PROGRAM Main
  VAR
    err : ERROR;
    ver : VERSION;
    major : UINT;
  END_VAR
  err := ERROR.TIME_OUT;
  ver := GetLibVersion();
  major := GetLibVersion().uiMajor;
END_PROGRAM
`;

describe("library cross type", () => {
  let tempDir: string;
  let pchPath: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-cross-type-"));
    if (hasGpp) pchPath = createPCH(tempDir);
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function library() {
    const built = compileStlib([{ source: LIB_SOURCE, fileName: "cbml.st" }], {
      name: "cbml",
      version: "5.0.0",
      namespace: "CBML",
    });
    expect(built.success, built.errors.map((e) => e.message).join("\n")).toBe(
      true,
    );
    return built.archive!;
  }

  it("compiles the three -L forms and rejects a different struct", () => {
    const archive = library();
    const result = compile(CONSUMER, { libraries: [archive] });
    expect(result.success, result.errors.map((e) => e.message).join("\n")).toBe(
      true,
    );
    expect(result.cppCode).toContain("CBML::ERROR::TIME_OUT");
    expect(result.cppCode).toContain("CBML::STATE::DORMANT");
    expect(result.cppCode).toContain("CBML::GETLIBVERSION()");
    expect(result.cppCode).toContain("CBML::GETLIBVERSION().UIMAJOR");

    const rejected = compile(
      `TYPE LOCAL_OTHER : STRUCT n : INT; END_STRUCT END_TYPE
       PROGRAM Main
         VAR other : LOCAL_OTHER; END_VAR
         other := CBML.GetLibVersion();
       END_PROGRAM`,
      { libraries: [archive] },
    );
    expect(rejected.success).toBe(false);
    const message = rejected.errors.map((e) => e.message).join("\n");
    expect(message).toContain("CBML.VERSION");
    expect(message).toContain("LOCAL_OTHER");

    const otherStruct = compile(
      `PROGRAM Main
         VAR other : CBML.OTHER; END_VAR
         other := CBML.GetLibVersion();
       END_PROGRAM`,
      { libraries: [archive] },
    );
    expect(otherStruct.success).toBe(false);
    const otherMessage = otherStruct.errors.map((e) => e.message).join("\n");
    expect(otherMessage).toContain("CBML.VERSION");
    expect(otherMessage).toContain("CBML.OTHER");

    const wrongEnum = compile(
      `PROGRAM Main
         VAR state : CBML.STATE; END_VAR
         state := CBML.ERROR.TIME_OUT;
       END_PROGRAM`,
      { libraries: [archive] },
    );
    expect(wrongEnum.success).toBe(false);
    const wrongEnumMessage = wrongEnum.errors.map((e) => e.message).join("\n");
    expect(wrongEnumMessage).toContain("CBML.ERROR");
    expect(wrongEnumMessage).toContain("CBML.STATE");

    const enumToStruct = compile(
      `PROGRAM Main
         VAR ver : CBML.VERSION; END_VAR
         ver := CBML.ERROR.TIME_OUT;
       END_PROGRAM`,
      { libraries: [archive] },
    );
    expect(enumToStruct.success).toBe(false);
    const enumToStructMessage = enumToStruct.errors
      .map((e) => e.message)
      .join("\n");
    expect(enumToStructMessage).toContain("CBML.ERROR");
    expect(enumToStructMessage).toContain("CBML.VERSION");

    const badMember = compile(
      `PROGRAM Main
         VAR err : CBML.ERROR; END_VAR
         err := CBML.ERROR.NOT_A_MEMBER;
       END_PROGRAM`,
      { libraries: [archive] },
    );
    expect(badMember.success).toBe(false);
    expect(badMember.errors.map((e) => e.message).join("\n")).toContain(
      "NOT_A_MEMBER",
    );
  });

  it("resolves a library method and a nested field in that namespace", () => {
    const archive = library();
    const accepted = compile(
      `TYPE VERSION : STRUCT uiMajor : UINT; END_STRUCT END_TYPE
       TYPE ERROR : INT (TIME_OUT := ${TIME_OUT_ORDINAL}); END_TYPE
       PROGRAM Main
         VAR
           r : CBML.Reader;
           v : CBML.VERSION;
           libe : CBML.ERROR;
           s : CBML.STATUS;
           n : UINT;
         END_VAR
         v := r.Get();
         libe := CBML.GetWrap().code;
         s := CBML.ERROR.TIME_OUT;
         n := CBML.GetBox().version.uiMajor;
       END_PROGRAM`,
      { libraries: [archive] },
    );
    expect(
      accepted.success,
      accepted.errors.map((e) => e.message).join("\n"),
    ).toBe(true);
    expect(accepted.headerCode).toContain("VERSION VERSION_{};");
    expect(accepted.cppCode).toContain("GETBOX_result.VERSION_.UIMAJOR");
    expect(accepted.cppCode).toContain("CBML::GETBOX().VERSION_.UIMAJOR");

    const localStruct = compile(
      `TYPE VERSION : STRUCT uiMajor : UINT; END_STRUCT END_TYPE
       PROGRAM Main
         VAR r : CBML.Reader; u : VERSION; END_VAR
         u := r.Get();
       END_PROGRAM`,
      { libraries: [archive] },
    );
    expect(localStruct.success).toBe(false);
    const localStructMessage = localStruct.errors
      .map((e) => e.message)
      .join("\n");
    expect(localStructMessage).toContain("CBML.VERSION");
    expect(localStructMessage).toContain("VERSION");

    const localEnum = compile(
      `TYPE ERROR : INT (TIME_OUT := ${TIME_OUT_ORDINAL}); END_TYPE
       PROGRAM Main
         VAR e : ERROR; END_VAR
         e := CBML.GetWrap().code;
       END_PROGRAM`,
      { libraries: [archive] },
    );
    expect(localEnum.success).toBe(false);
    const localEnumMessage = localEnum.errors.map((e) => e.message).join("\n");
    expect(localEnumMessage).toContain("CBML.ERROR");
    expect(localEnumMessage).toContain("ERROR");
  });

  it("rejects an unknown enumeration member written with #", () => {
    const bad = compile(`
      TYPE ERROR : INT (TIME_OUT := ${TIME_OUT_ORDINAL}); END_TYPE
      PROGRAM Main
        VAR err : ERROR; END_VAR
        err := ERROR#NOT_A_MEMBER;
      END_PROGRAM`);
    expect(bad.success).toBe(false);
    expect(bad.errors.map((e) => e.message).join("\n")).toContain(
      "NOT_A_MEMBER",
    );

    const good = compile(`
      TYPE ERROR : INT (TIME_OUT := ${TIME_OUT_ORDINAL}); END_TYPE
      PROGRAM Main
        VAR err : ERROR; END_VAR
        err := ERROR#TIME_OUT;
      END_PROGRAM`);
    expect(good.success, good.errors.map((e) => e.message).join("\n")).toBe(
      true,
    );
  });

  it("rejects every member when the library recorded none", () => {
    const archive = library();
    const stripped = {
      ...archive,
      manifest: {
        ...archive.manifest,
        types: archive.manifest.types.map((t) =>
          t.name.toUpperCase() === "ERROR" ? { ...t, members: [] } : t,
        ),
      },
    };
    const result = compile(
      `PROGRAM Main
         VAR err : CBML.ERROR; END_VAR
         err := CBML.ERROR.TIME_OUT;
       END_PROGRAM`,
      { libraries: [stripped] },
    );
    expect(result.success).toBe(false);
    expect(result.errors.map((e) => e.message).join("\n")).toContain(
      "TIME_OUT",
    );
  });

  it("reads a property and a subscript on a call result", () => {
    const result = compile(`
      INTERFACE IHas
        PROPERTY Speed : UINT
        END_PROPERTY
      END_INTERFACE
      FUNCTION_BLOCK Holder
        METHOD Get : IHas
        END_METHOD
      END_FUNCTION_BLOCK
      TYPE BOX : STRUCT
        arr : ARRAY[0..3] OF UINT;
      END_STRUCT END_TYPE
      FUNCTION GetBox : BOX
      END_FUNCTION
      PROGRAM Main
        VAR h : Holder; n : UINT; END_VAR
        n := h.Get().Speed;
        n := GetBox().arr[0];
      END_PROGRAM`);
    expect(result.success, result.errors.map((e) => e.message).join("\n")).toBe(
      true,
    );
    expect(result.cppCode).toContain("get_SPEED()");
    expect(result.cppCode).toContain(".at(");
  });

  it("keeps the three forms in one compilation unit", () => {
    const result = compile(SAME_UNIT);
    expect(result.success, result.errors.map((e) => e.message).join("\n")).toBe(
      true,
    );
    expect(result.cppCode).toContain("ERROR::TIME_OUT");
    expect(result.cppCode).toContain("GETLIBVERSION().UIMAJOR");
  });

  it.skipIf(!hasGpp)("runs the -L forms and reads the real values", () => {
    const archive = library();
    const result = compile(CONSUMER, { libraries: [archive] });
    expect(result.success, result.errors.map((e) => e.message).join("\n")).toBe(
      true,
    );
    const stdout = compileAndRunStandalone({
      tempDir,
      pchPath,
      headerCode: result.headerCode,
      cppCode: result.cppCode,
      testName: "cross_type",
      mainCode: `
#include "generated.hpp"
#include <iostream>
int main() {
  strucpp::Program_MAIN prog;
  prog.run();
  std::cout << static_cast<int>(static_cast<strucpp::CBML::ERROR>(prog.ERR)) << "\\n";
  std::cout << static_cast<int>(static_cast<strucpp::CBML::STATE>(prog.STATE)) << "\\n";
  std::cout << static_cast<int>(prog.MAJOR.get()) << "\\n";
  std::cout << static_cast<int>(prog.VER.UIMAJOR.get()) << "\\n";
  std::cout << static_cast<int>(prog.VER.UIMINOR.get()) << "\\n";
  std::cout << static_cast<int>(prog.MINOR.get()) << "\\n";
  std::cout << static_cast<int>(prog.TIMEOUT_MATCH.get()) << "\\n";
  std::cout << static_cast<int>(prog.DORMANT_MATCH.get()) << "\\n";
  return 0;
}
`,
    });
    expect(stdout.split("\n")).toEqual([
      String(TIME_OUT_ORDINAL),
      String(DORMANT_ORDINAL),
      String(LIB_MAJOR),
      String(LIB_MAJOR),
      String(LIB_MINOR),
      String(LIB_MINOR),
      String(BOOL_TRUE),
      String(BOOL_TRUE),
    ]);
  });
});
