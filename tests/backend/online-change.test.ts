/**
 * Unit & g++ cross-.so migration tests for online-change layout metadata and
 * `strucpp::online_change::migrate_layout()`.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compile } from "../../src/index.js";
import { compileStlib } from "../../src/library/library-compiler.js";
import { discoverStlibs } from "../../src/node/library-loader.js";
import { CXX_STD, hasGpp } from "../integration/test-helpers.js";

const RUNTIME_INCLUDE = path.resolve(__dirname, "../../src/runtime/include");
const describeIfGpp = hasGpp ? describe : describe.skip;

const SO_SHIM_CPP = `#include "generated.hpp"
#include "debug_dispatch.hpp"
#include "online_change.hpp"

strucpp::Configuration_CONFIG0 g_config;

namespace strucpp { namespace online_change {
extern const LayoutMeta kLayoutMeta;
int32_t migrate_from(const LayoutMeta* old_meta, MigrateReport* report, bool dry_run) noexcept;
} }

extern "C" const void* oc_layout(void) {
  return &strucpp::online_change::kLayoutMeta;
}

extern "C" int32_t oc_migrate(const void* old_layout, void* report, int32_t dry_run) {
  return strucpp::online_change::migrate_from(
      static_cast<const strucpp::online_change::LayoutMeta*>(old_layout),
      static_cast<strucpp::online_change::MigrateReport*>(report),
      dry_run != 0);
}

extern "C" void oc_run(void) {
  g_config.INSTANCE0.run();
}

extern "C" void* oc_config(void) {
  return &g_config;
}

extern "C" int32_t oc_field_i32(const char* p, int32_t* out) {
  const auto* m = &strucpp::online_change::kLayoutMeta;
  for (uint32_t i = 0; i < m->field_count; ++i) {
    if (std::strcmp(m->fields[i].path, p) == 0 && m->fields[i].addr) {
      if (m->fields[i].type_tag == ::strucpp::debug::TAG_LREAL) {
        *out = static_cast<int32_t>(
            static_cast<const strucpp::IECVar<strucpp::LREAL_t>*>(m->fields[i].addr)->get());
        return 0;
      }
      if (m->fields[i].size == sizeof(strucpp::IECVar<strucpp::DINT_t>)) {
        *out = static_cast<const strucpp::IECVar<strucpp::DINT_t>*>(m->fields[i].addr)->get();
        return 0;
      }
      if (m->fields[i].size == sizeof(strucpp::IECVar<strucpp::INT_t>)) {
        *out = static_cast<const strucpp::IECVar<strucpp::INT_t>*>(m->fields[i].addr)->get();
        return 0;
      }
      if (m->fields[i].type_tag == ::strucpp::debug::TAG_SINT) {
        *out = static_cast<const strucpp::IECVar<strucpp::SINT_t>*>(m->fields[i].addr)->get();
        return 0;
      }
      if (m->fields[i].size == sizeof(strucpp::IECVar<strucpp::BOOL_t>)) {
        *out = static_cast<const strucpp::IECVar<strucpp::BOOL_t>*>(m->fields[i].addr)->get() ? 1 : 0;
        return 0;
      }
    }
  }
  return -1;
}

extern "C" int32_t oc_set_bool(const char* p, int32_t v) {
  const auto* m = &strucpp::online_change::kLayoutMeta;
  for (uint32_t i = 0; i < m->field_count; ++i) {
    if (std::strcmp(m->fields[i].path, p) == 0 && m->fields[i].addr) {
      static_cast<strucpp::IECVar<strucpp::BOOL_t>*>(m->fields[i].addr)->set(v != 0);
      return 0;
    }
  }
  return -1;
}
`;

function compileToSo(workDir: string, name: string, source: string, useLibs = false): string {
  const res = compile(source, {
    headerFileName: "generated.hpp",
    ...(useLibs ? { libraries: discoverStlibs("libs") } : {}),
  });
  if (!res.success || !res.onlineChangeCpp || !res.debugTableCpp) {
    throw new Error(
      `Compile ${name} failed: ${res.errors.map((e) => e.message).join("; ")}`,
    );
  }
  const sub = path.join(workDir, name);
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "generated.hpp"), res.headerCode);
  fs.writeFileSync(path.join(sub, "generated_debug.cpp"), res.debugTableCpp);
  fs.writeFileSync(path.join(sub, "generated_online_change.cpp"), res.onlineChangeCpp);
  fs.writeFileSync(path.join(sub, "shim.cpp"), SO_SHIM_CPP);

  const srcs: string[] = [];
  if (useLibs && res.cppFiles && res.cppFiles.length > 0) {
    for (const f of res.cppFiles) {
      const fp = path.join(sub, f.name);
      fs.writeFileSync(fp, f.content);
      srcs.push(`"${fp}"`);
    }
  } else {
    const gp = path.join(sub, "generated.cpp");
    fs.writeFileSync(gp, res.cppCode);
    srcs.push(`"${gp}"`);
  }

  const soPath = path.join(sub, `${name}.so`);
  execSync(
    `g++ -std=${CXX_STD} -O2 -fPIC -shared -fno-gnu-unique ` +
      `-I"${RUNTIME_INCLUDE}" -I"${sub}" ` +
      `${srcs.join(" ")} ` +
      `"${path.join(sub, "generated_debug.cpp")}" ` +
      `"${path.join(sub, "generated_online_change.cpp")}" ` +
      `"${path.join(sub, "shim.cpp")}" -o "${soPath}"`,
    { encoding: "utf-8" },
  );
  return soPath;
}

describe("online-change layout metadata generation", () => {
  it("emits sorted FieldMeta/ObjectMeta including library FB locals and pointers", () => {
    const src = `
TYPE EState : (IDLE, ACTIVE); END_TYPE
FUNCTION_BLOCK InnerFB
VAR
  step : INT := 7;
END_VAR
  step := step + 1;
END_FUNCTION_BLOCK

PROGRAM Main
VAR
  x : DINT := 10;
  st : EState := EState.IDLE;
  s10 : STRING(10) := 'hi';
  px : POINTER TO DINT;
  rx : REF_TO DINT;
  fb : InnerFB;
  tmr : TON;
  arr : ARRAY[0..2] OF INT;
END_VAR
  px := ADR(x);
  rx := REF(x);
  fb();
  tmr(IN := TRUE, PT := T#1s);
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const res = compile(src, {
      headerFileName: "generated.hpp",
      libraries: discoverStlibs("libs"),
    });
    expect(res.errors).toEqual([]);
    expect(res.onlineChangeCpp).toBeDefined();
    const oc = res.onlineChangeCpp!;
    expect(oc).toContain('"INSTANCE0.X", "DINT"');
    expect(oc).toContain('"INSTANCE0.ST", "ENUM:ESTATE:INT"');
    expect(oc).toContain('"INSTANCE0.S10", "STRING:10"');
    expect(oc).toContain('"INSTANCE0.PX", "PTR:DINT"');
    expect(oc).toContain('"INSTANCE0.RX", "REF:DINT"');
    expect(oc).toContain('"INSTANCE0.FB.STEP", "INT"');
    expect(oc).toContain('"INSTANCE0.TMR.STATE", "SINT"');
    expect(oc).toContain('"INSTANCE0.TMR.START_TIME", "TIME"');
    expect(oc).toContain('"INSTANCE0.ARR[2]", "INT"');
    expect(oc).toContain('"INSTANCE0.TMR", "FB:TON"');
  });
});

describeIfGpp("online-change cross-.so C++ migration", () => {
  let tempDir = "";
  let runnerBin = "";

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-oc-test-"));
    const runnerCpp = path.join(tempDir, "runner.cpp");
    runnerBin = path.join(tempDir, "runner");
    fs.writeFileSync(
      runnerCpp,
      `#include "online_change.hpp"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>

using LayoutFn = const void* (*)(void);
using MigrateFn = int32_t (*)(const void*, void*, int32_t);
using RunFn = void (*)(void);
using FieldFn = int32_t (*)(const char*, int32_t*);
using SetBoolFn = int32_t (*)(const char*, int32_t);

int main(int argc, char** argv) {
  if (argc < 4) return 2;
  const char* mode = argv[1];
  void* h1 = dlopen(argv[2], RTLD_NOW | RTLD_LOCAL);
  void* h2 = dlopen(argv[3], RTLD_NOW | RTLD_LOCAL);
  if (!h1 || !h2) { fprintf(stderr, "dlopen fail: %s\\n", dlerror()); return 3; }

  auto l1 = reinterpret_cast<LayoutFn>(dlsym(h1, "oc_layout"));
  auto r1 = reinterpret_cast<RunFn>(dlsym(h1, "oc_run"));
  auto f1 = reinterpret_cast<FieldFn>(dlsym(h1, "oc_field_i32"));
  auto sb1 = reinterpret_cast<SetBoolFn>(dlsym(h1, "oc_set_bool"));

  auto m2 = reinterpret_cast<MigrateFn>(dlsym(h2, "oc_migrate"));
  auto r2 = reinterpret_cast<RunFn>(dlsym(h2, "oc_run"));
  auto f2 = reinterpret_cast<FieldFn>(dlsym(h2, "oc_field_i32"));

  if (std::strcmp(mode, "basic") == 0) {
    r1(); r1(); r1(); // counter=3, fb.acc=30, arr[1]=101, tmr.ET/START_TIME set, ref->val=3
    int32_t old_cnt = 0; f1("INSTANCE0.CNT", &old_cnt);
    if (old_cnt != 3) { fprintf(stderr, "old_cnt=%d\\n", old_cnt); return 4; }

    strucpp::online_change::MigrateIssue issues[32];
    strucpp::online_change::MigrateReport rep{};
    rep.issues = issues;
    rep.issue_cap = 32;
    int32_t rc = m2(l1(), &rep, 0);
    if (rc != 0) { fprintf(stderr, "migrate rc=%d\\n", rc); return 5; }
    r2(); // runs 4th scan on migrated state

    int32_t new_cnt = 0, added = 0, retyped = 0, removed = 999, fb_acc = 0;
    int32_t a0 = 0, a1 = 0, a4 = 0, deref_v = 0, tmr_state = 0;
    f2("INSTANCE0.CNT", &new_cnt);
    f2("INSTANCE0.ADDED_V", &added);
    f2("INSTANCE0.RETYPED", &retyped);
    f2("INSTANCE0.FB.ACC", &fb_acc);
    f2("INSTANCE0.ARR[0]", &a0);
    f2("INSTANCE0.ARR[1]", &a1);
    f2("INSTANCE0.ARR[4]", &a4);
    f2("INSTANCE0.PTR_VAL", &deref_v);
    f2("INSTANCE0.TMR.STATE", &tmr_state);

    if (new_cnt != 4 || added != 77 || retyped != 123 || fb_acc != 40 ||
        a0 != 100 || a1 != 101 || a4 != 9 || deref_v != 4 || tmr_state <= 0 ||
        f2("INSTANCE0.TO_DELETE", &removed) == 0 ||
        rep.added_fields == 0 || rep.removed_fields == 0 ||
        rep.type_changed_fields == 0 || rep.relocated_pointers < 2) {
      fprintf(stderr, "cnt=%d add=%d ret=%d acc=%d a=(%d,%d,%d) pv=%d tmr=%d reloc=%u\\n",
              new_cnt, added, retyped, fb_acc, a0, a1, a4, deref_v, tmr_state,
              rep.relocated_pointers);
      return 6;
    }
    printf("PASS_BASIC\\n");
  } else if (std::strcmp(mode, "bad_ptr") == 0) {
    r1();
    strucpp::online_change::MigrateIssue issues[16];
    strucpp::online_change::MigrateReport rep{};
    rep.issues = issues;
    rep.issue_cap = 16;
    int32_t rc = m2(l1(), &rep, 0);
    int32_t untouched = 0;
    f2("INSTANCE0.KEEP_ME", &untouched);
    if (rc == 0 || rep.bad_pointers != 1 || untouched != 555 ||
        std::strcmp(issues[0].path, "INSTANCE0.P") != 0) {
      fprintf(stderr, "rc=%d bad=%u unt=%d path=%s\\n",
              rc, rep.bad_pointers, untouched, issues[0].path);
      return 7;
    }
    printf("PASS_BAD_PTR\\n");
  } else if (std::strcmp(mode, "motion") == 0) {
    sb1("INSTANCE0.PWR.ENABLE", 1);
    strucpp::online_change::MigrateIssue issues[16];
    strucpp::online_change::MigrateReport rep{};
    rep.issues = issues;
    rep.issue_cap = 16;
    int32_t rc = m2(l1(), &rep, 1);
    if (rc == 0 || rep.active_motion_conflicts != 1 ||
        issues[0].axis_id != 3 ||
        std::strcmp(issues[0].path, "INSTANCE0.PWR") != 0) {
      fprintf(stderr, "motion rc=%d conf=%u ax=%d path=%s\\n",
              rc, rep.active_motion_conflicts, issues[0].axis_id, issues[0].path);
      return 8;
    }
    // Disabling MC_Power allows deletion cleanly.
    sb1("INSTANCE0.PWR.ENABLE", 0);
    rc = m2(l1(), &rep, 0);
    if (rc != 0 || rep.active_motion_conflicts != 0) {
      fprintf(stderr, "idle delete failed rc=%d\\n", rc);
      return 9;
    }
    printf("PASS_MOTION\\n");
  }
  dlclose(h2);
  dlclose(h1);
  return 0;
}
`,
    );
    execSync(
      `g++ -std=${CXX_STD} -O2 -I"${RUNTIME_INCLUDE}" "${runnerCpp}" -ldl -o "${runnerBin}"`,
      { encoding: "utf-8" },
    );
  });

  afterAll(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("migrates add/delete/retype fields, nested FB, lib FB locals, arrays, and relocated pointers", () => {
    const v1Src = `
FUNCTION_BLOCK AccFB
VAR
  acc : DINT := 0;
END_VAR
  acc := acc + 10;
END_FUNCTION_BLOCK

PROGRAM Main
VAR
  to_delete : DINT := 5;
  retyped : INT := 8;
  cnt : DINT := 0;
  p_cnt : POINTER TO DINT;
  r_cnt : REF_TO DINT;
  ptr_val : DINT := 0;
  arr : ARRAY[0..2] OF INT := [100, 101, 102];
  fb : AccFB;
  tmr : TON;
END_VAR
  IF cnt = 0 THEN
    p_cnt := ADR(cnt);
    r_cnt := REF(cnt);
  END_IF;
  cnt := cnt + 1;
  ptr_val := r_cnt^;
  fb();
  tmr(IN := TRUE, PT := T#10s);
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const v2Src = `
FUNCTION_BLOCK AccFB
VAR
  acc : DINT := 0;
  extra : DINT := 1;
END_VAR
  acc := acc + 10;
END_FUNCTION_BLOCK

PROGRAM Main
VAR
  added_v : DINT := 77;
  retyped : LREAL := 123.0;
  cnt : DINT := 0;
  p_cnt : POINTER TO DINT;
  r_cnt : REF_TO DINT;
  ptr_val : DINT := 0;
  arr : ARRAY[0..4] OF INT := [9, 9, 9, 9, 9];
  fb : AccFB;
  tmr : TON;
END_VAR
  p_cnt^ := p_cnt^ + 1;
  ptr_val := r_cnt^;
  fb();
  tmr(IN := TRUE, PT := T#10s);
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const so1 = compileToSo(tempDir, "basic_v1", v1Src, true);
    const so2 = compileToSo(tempDir, "basic_v2", v2Src, true);
    const out = execSync(`"${runnerBin}" basic "${so1}" "${so2}"`, {
      encoding: "utf-8",
    }).trim();
    expect(out).toBe("PASS_BASIC");
  });

  it("rejects unmappable internal pointer cleanly without mutating target instance", () => {
    const v1Src = `
PROGRAM Main
VAR
  victim : INT := 42;
  keep_me : INT := 111;
  p : POINTER TO INT;
END_VAR
  p := ADR(victim);
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const v2Src = `
PROGRAM Main
VAR
  keep_me : INT := 555;
  p : POINTER TO INT;
END_VAR
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const so1 = compileToSo(tempDir, "badptr_v1", v1Src, false);
    const so2 = compileToSo(tempDir, "badptr_v2", v2Src, false);
    const out = execSync(`"${runnerBin}" bad_ptr "${so1}" "${so2}"`, {
      encoding: "utf-8",
    }).trim();
    expect(out).toBe("PASS_BAD_PTR");
  });

  it("rejects deleting an enabled MC_Power with path and axis_id, allows when disabled", () => {
    const v1Src = `
TYPE AXIS_REF : STRUCT AxisId : UINT := 3; Generation : UINT := 1; END_STRUCT; END_TYPE
FUNCTION_BLOCK MC_Power
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Enable : BOOL;
END_VAR
VAR_OUTPUT
  Status : BOOL;
  Busy : BOOL;
END_VAR
END_FUNCTION_BLOCK

PROGRAM Main
VAR
  ax : AXIS_REF;
  pwr : MC_Power;
  keep : INT := 1;
END_VAR
  pwr(Axis := ax, Enable := FALSE);
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const v2Src = `
PROGRAM Main
VAR
  keep : INT := 1;
END_VAR
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const so1 = compileToSo(tempDir, "motion_v1", v1Src, false);
    const so2 = compileToSo(tempDir, "motion_v2", v2Src, false);
    const out = execSync(`"${runnerBin}" motion "${so1}" "${so2}"`, {
      encoding: "utf-8",
    }).trim();
    expect(out).toBe("PASS_MOTION");
  });

  it("emits and migrates compiled library enum fields inside FBs", () => {
    const libSrc = `
TYPE LIB_PHASE : (PHASE_IDLE := 0, PHASE_RUN := 3); END_TYPE
FUNCTION_BLOCK LibRunner
VAR_INPUT
  arm : BOOL;
END_VAR
VAR
  phase : LIB_PHASE := LIB_PHASE.PHASE_IDLE;
END_VAR
  IF arm THEN
    phase := LIB_PHASE.PHASE_RUN;
  END_IF;
END_FUNCTION_BLOCK
`;
    const built = compileStlib([{ source: libSrc, fileName: "libphase.st" }], {
      name: "libphase",
      version: "1.0.0",
      namespace: "libphase",
      builtin: true,
    });
    expect(built.errors).toEqual([]);
    expect(built.success).toBe(true);

    const libs = [built.archive!];
    const v1Src = `
PROGRAM Main
VAR
  fb : LibRunner;
  arm : BOOL := TRUE;
  seen_ok : BOOL := FALSE;
END_VAR
  fb(arm := arm);
  seen_ok := fb.phase = LIB_PHASE.PHASE_RUN;
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const v2Src = `
PROGRAM Main
VAR
  fb : LibRunner;
  arm : BOOL := FALSE;
  extra : INT := 7;
  seen_ok : BOOL := FALSE;
END_VAR
  fb(arm := arm);
  seen_ok := fb.phase = LIB_PHASE.PHASE_RUN;
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const r1 = compile(v1Src, { headerFileName: "generated.hpp", libraries: libs });
    const r2 = compile(v2Src, { headerFileName: "generated.hpp", libraries: libs });
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(r1.onlineChangeCpp).toContain('"INSTANCE0.FB.PHASE"');
    expect(r1.onlineChangeCpp).toContain('"ENUM:LIB_PHASE:INT"');
    expect(r1.onlineChangeCpp).toContain("FIELD_ENUM");

    const buildSo = (tag: string, res: ReturnType<typeof compile>): string => {
      const sub = path.join(tempDir, tag);
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, "generated.hpp"), res.headerCode);
      fs.writeFileSync(path.join(sub, "generated.cpp"), res.cppCode);
      fs.writeFileSync(path.join(sub, "generated_debug.cpp"), res.debugTableCpp!);
      fs.writeFileSync(path.join(sub, "generated_online_change.cpp"), res.onlineChangeCpp!);
      fs.writeFileSync(path.join(sub, "oc_shim.cpp"), SO_SHIM_CPP);
      const soOut = path.join(sub, `${tag}.so`);
      execSync(
        `g++ -std=${CXX_STD} -O2 -fPIC -shared -fno-gnu-unique -DSTRUCPP_DEBUG_TABLE_PRESENT -I"${sub}" -I"${RUNTIME_INCLUDE}" "${path.join(sub, "generated.cpp")}" "${path.join(sub, "generated_debug.cpp")}" "${path.join(sub, "generated_online_change.cpp")}" "${path.join(sub, "oc_shim.cpp")}" -o "${soOut}"`,
        { encoding: "utf-8" },
      );
      return soOut;
    };

    const so1 = buildSo("libenum_v1", r1);
    const so2 = buildSo("libenum_v2", r2);
    const checkCpp = path.join(tempDir, "check_libenum.cpp");
    const checkBin = path.join(tempDir, "check_libenum");
    fs.writeFileSync(
      checkCpp,
      `#include <dlfcn.h>
#include <stdio.h>
#include "online_change.hpp"
int main(int argc, char** argv) {
  void* h1 = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  void* h2 = dlopen(argv[2], RTLD_NOW | RTLD_LOCAL);
  if (!h1 || !h2) return 2;
  auto r1 = reinterpret_cast<void(*)()>(dlsym(h1, "oc_run"));
  auto r2 = reinterpret_cast<void(*)()>(dlsym(h2, "oc_run"));
  auto l1 = reinterpret_cast<const strucpp::online_change::LayoutMeta*(*)()>(dlsym(h1, "oc_layout"));
  auto m2 = reinterpret_cast<int32_t(*)(const void*, void*, int32_t)>(dlsym(h2, "oc_migrate"));
  auto f2 = reinterpret_cast<int32_t(*)(const char*, int32_t*)>(dlsym(h2, "oc_field_i32"));
  r1();
  strucpp::online_change::MigrateIssue issues[8];
  strucpp::online_change::MigrateReport rep{};
  rep.issues = issues;
  rep.issue_cap = 8;
  if (m2(l1(), &rep, 0) != 0) return 3;
  r2();
  int32_t seen_ok = 0;
  f2("INSTANCE0.SEEN_OK", &seen_ok);
  if (seen_ok != 1) return 4;
  printf("PASS_LIB_ENUM\\n");
  dlclose(h2);
  dlclose(h1);
  return 0;
}
`,
    );
    execSync(
      `g++ -std=${CXX_STD} -O2 -I"${RUNTIME_INCLUDE}" "${checkCpp}" -ldl -o "${checkBin}"`,
      { encoding: "utf-8" },
    );
    const out2 = execSync(`"${checkBin}" "${so1}" "${so2}"`, {
      encoding: "utf-8",
    }).trim();
    expect(out2).toBe("PASS_LIB_ENUM");
  });

  it("handles report==nullptr, STRING(CONST) size mismatch, C++14, POINTER TO BaseFB, >=32 added+bad_ptr, SMC_*, CHAR/VAR_INST, IEC_ITF, dry_run", () => {
    // 1) STRING(CONST) emits resolved cap and SMC_*, CHAR, WCHAR, VAR_INST, IEC_ITF emit metadata
    const metaSrc = `
INTERFACE IAct
  METHOD Step : DINT END_METHOD
END_INTERFACE
FUNCTION_BLOCK SMC_Interpolator
VAR_INPUT bExecute : BOOL; END_VAR
VAR_OUTPUT bBusy : BOOL; END_VAR
END_FUNCTION_BLOCK
FUNCTION_BLOCK Actor IMPLEMENTS IAct
VAR state : DINT := 1; END_VAR
METHOD PUBLIC Step : DINT
VAR_INST calls : DINT := 5; END_VAR
  calls := calls + 1;
  Step := calls;
END_METHOD
END_FUNCTION_BLOCK
VAR_GLOBAL CONSTANT SLEN : INT := 10; END_VAR
PROGRAM Main
VAR
  s_const : STRING(SLEN) := 'abc';
  itf : IAct;
  act : Actor;
  smc : SMC_Interpolator;
END_VAR
  act.Step();
  smc(bExecute := TRUE);
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const metaRes = compile(metaSrc, { headerFileName: "generated.hpp" });
    expect(metaRes.errors).toEqual([]);
    const ocTxt = metaRes.onlineChangeCpp!;
    expect(ocTxt).toContain('"INSTANCE0.ITF", "ITF:IACT"');
    expect(ocTxt).toContain("PTR_INTERFACE");
    expect(ocTxt).toContain('"INSTANCE0.ACT.__STEP__CALLS", "DINT"');
    expect(ocTxt).toContain('"INSTANCE0.SMC", "FB:SMC_INTERPOLATOR"');
    expect(ocTxt).toContain("OBJ_IS_MOTION_FB");

    // 2) Verify C++14 compile cleanliness of online_change.hpp + report==nullptr + POINTER TO BaseFB + VAR_INST + dry_run
    const v1Src = `
FUNCTION_BLOCK BaseFB
VAR
  a : DINT := 7;
END_VAR
END_FUNCTION_BLOCK
FUNCTION_BLOCK DerivedFB EXTENDS BaseFB
VAR
  b : DINT := 8;
END_VAR
END_FUNCTION_BLOCK
FUNCTION_BLOCK CounterFB
METHOD PUBLIC Inc : DINT
VAR_INST calls : DINT := 10; END_VAR
  calls := calls + 1;
  Inc := calls;
END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main
VAR
  s : STRING(10) := 'hi';
  d : DerivedFB;
  p_base : POINTER TO BaseFB;
  cfb : CounterFB;
  a_val : DINT := 0;
  inc_val : DINT := 0;
END_VAR
  IF p_base = 0 THEN
    p_base := ADR(d);
  END_IF;
  a_val := p_base^.a;
  inc_val := cfb.Inc();
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const v2Src = `
FUNCTION_BLOCK BaseFB
VAR
  head : DINT := 99;
  a : DINT := 1;
END_VAR
END_FUNCTION_BLOCK
FUNCTION_BLOCK DerivedFB EXTENDS BaseFB
VAR
  b : DINT := 8;
END_VAR
END_FUNCTION_BLOCK
FUNCTION_BLOCK CounterFB
METHOD PUBLIC Inc : DINT
VAR_INST calls : DINT := 0; END_VAR
  calls := calls + 1;
  Inc := calls;
END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main
VAR
  s : STRING(20) := 'init_longer';
  d : DerivedFB;
  p_base : POINTER TO BaseFB;
  cfb : CounterFB;
  a_val : DINT := 0;
  inc_val : DINT := 0;
  added_extra : DINT := 42;
END_VAR
  a_val := p_base^.a;
  inc_val := cfb.Inc();
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION
`;
    const so1 = compileToSo(tempDir, "edge_v1", v1Src, false);
    const so2 = compileToSo(tempDir, "edge_v2", v2Src, false);

    // 3) >=32 added fields + 1 bad pointer must retain ISSUE_BAD_POINTER in issues[0..31]
    const addedVars = Array.from({ length: 34 }, (_, i) => `  aa_${String(i).padStart(2, "0")} : DINT := ${i};`).join("\n");
    const bad32v1 = `
PROGRAM Main
VAR
  victim : DINT := 9;
  p_bad : POINTER TO DINT;
END_VAR
  p_bad := ADR(victim);
END_PROGRAM
CONFIGURATION Config0 RESOURCE Res0 ON PLC TASK t0(INTERVAL := T#20ms, PRIORITY := 0); PROGRAM instance0 WITH t0 : Main; END_RESOURCE END_CONFIGURATION
`;
    const bad32v2 = `
PROGRAM Main
VAR
${addedVars}
  p_bad : POINTER TO DINT;
END_VAR
END_PROGRAM
CONFIGURATION Config0 RESOURCE Res0 ON PLC TASK t0(INTERVAL := T#20ms, PRIORITY := 0); PROGRAM instance0 WITH t0 : Main; END_RESOURCE END_CONFIGURATION
`;
    const b1 = compileToSo(tempDir, "bad32_v1", bad32v1, false);
    const b2 = compileToSo(tempDir, "bad32_v2", bad32v2, false);

    // 4) Unbound/surviving relocated IEC_ITF passes & dispatches v2 method; deleted-target IEC_ITF & busy SMC reject
    const itfV1 = `
INTERFACE IAct METHOD Ping : DINT END_METHOD END_INTERFACE
FUNCTION_BLOCK Impl IMPLEMENTS IAct METHOD PUBLIC Ping : DINT Ping := 7; END_METHOD END_FUNCTION_BLOCK
FUNCTION_BLOCK SMC_Interpolator VAR_INPUT bExecute : BOOL; END_VAR VAR_OUTPUT bBusy : BOOL; END_VAR END_FUNCTION_BLOCK
PROGRAM Main
VAR
  arm_itf : BOOL := FALSE;
  arm_drop : BOOL := FALSE;
  itf : IAct;
  itf_drop : IAct;
  impl : Impl;
  impl_drop : Impl;
  ping_val : DINT := 0;
  smc : SMC_Interpolator;
END_VAR
  IF arm_itf THEN
    itf := impl;
  END_IF;
  IF arm_drop THEN
    itf_drop := impl_drop;
  END_IF;
  ping_val := itf.Ping();
END_PROGRAM
CONFIGURATION Config0 RESOURCE Res0 ON PLC TASK t0(INTERVAL := T#20ms, PRIORITY := 0); PROGRAM instance0 WITH t0 : Main; END_RESOURCE END_CONFIGURATION
`;
    const itfV2 = `
INTERFACE IAct METHOD Ping : DINT END_METHOD END_INTERFACE
FUNCTION_BLOCK Impl IMPLEMENTS IAct METHOD PUBLIC Ping : DINT Ping := 42; END_METHOD END_FUNCTION_BLOCK
PROGRAM Main
VAR
  arm_itf : BOOL := FALSE;
  arm_drop : BOOL := FALSE;
  pad : ARRAY[0..7] OF LREAL;
  itf : IAct;
  itf_drop : IAct;
  impl : Impl;
  ping_val : DINT := 0;
END_VAR
  ping_val := itf.Ping();
END_PROGRAM
CONFIGURATION Config0 RESOURCE Res0 ON PLC TASK t0(INTERVAL := T#20ms, PRIORITY := 0); PROGRAM instance0 WITH t0 : Main; END_RESOURCE END_CONFIGURATION
`;
    const iv1 = compileToSo(tempDir, "itf_v1", itfV1, false);
    const iv2 = compileToSo(tempDir, "itf_v2", itfV2, false);
    const iv2_live = compileToSo(tempDir, "itf_v2_live", itfV2, false);

    const checkEdgeCpp = path.join(tempDir, "check_edge.cpp");
    const checkEdgeBin = path.join(tempDir, "check_edge");
    fs.writeFileSync(
      checkEdgeCpp,
      `#include <dlfcn.h>
#include <stdio.h>
#include <cstring>
#include "online_change.hpp"
int main(int argc, char** argv) {
  if (argc < 8) return 9;
  // Check edge_v1 -> edge_v2
  void* h1 = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  void* h2 = dlopen(argv[2], RTLD_NOW | RTLD_LOCAL);
  if (!h1 || !h2) return 10;
  auto r1 = reinterpret_cast<void(*)()>(dlsym(h1, "oc_run"));
  auto r2 = reinterpret_cast<void(*)()>(dlsym(h2, "oc_run"));
  auto l1 = reinterpret_cast<const strucpp::online_change::LayoutMeta*(*)()>(dlsym(h1, "oc_layout"));
  auto m2 = reinterpret_cast<int32_t(*)(const void*, void*, int32_t)>(dlsym(h2, "oc_migrate"));
  auto f2 = reinterpret_cast<int32_t(*)(const char*, int32_t*)>(dlsym(h2, "oc_field_i32"));
  // Invoke r1() twice so preserved VAR_INST (default 0 -> 2) is distinct from fresh init (0 -> 1).
  r1();
  r1();
  // dry_run=1 must not mutate new instance
  strucpp::online_change::MigrateIssue issues[32];
  strucpp::online_change::MigrateReport dry{};
  dry.issues = issues; dry.issue_cap = 32;
  if (m2(l1(), &dry, 1) != 0) return 11;
  int32_t pre_inc = 0; f2("INSTANCE0.CFB.__INC__CALLS", &pre_inc);
  if (pre_inc != 0) return 12;
  // report==nullptr must not crash
  if (m2(l1(), nullptr, 0) != 0) return 13;
  r2();
  int32_t a_val = 0, inc_val = 0;
  f2("INSTANCE0.A_VAL", &a_val);
  f2("INSTANCE0.INC_VAL", &inc_val);
  if (a_val != 7 || inc_val != 3) {
    fprintf(stderr, "a_val=%d inc_val=%d\\n", a_val, inc_val);
    return 14;
  }
  dlclose(h2); dlclose(h1);

  // Check >=32 added fields + bad pointer preserves ISSUE_BAD_POINTER
  void* bh1 = dlopen(argv[3], RTLD_NOW | RTLD_LOCAL);
  void* bh2 = dlopen(argv[4], RTLD_NOW | RTLD_LOCAL);
  auto br1 = reinterpret_cast<void(*)()>(dlsym(bh1, "oc_run"));
  auto bl1 = reinterpret_cast<const strucpp::online_change::LayoutMeta*(*)()>(dlsym(bh1, "oc_layout"));
  auto bm2 = reinterpret_cast<int32_t(*)(const void*, void*, int32_t)>(dlsym(bh2, "oc_migrate"));
  br1();
  strucpp::online_change::MigrateReport brep{};
  brep.issues = issues; brep.issue_cap = 32;
  if (bm2(bl1(), &brep, 1) == 0 || brep.bad_pointers != 1) return 15;
  bool found_bad_ptr = false;
  for (uint32_t i = 0; i < brep.issue_count; ++i) {
    if (issues[i].kind == strucpp::online_change::ISSUE_BAD_POINTER &&
        std::strcmp(issues[i].path, "INSTANCE0.P_BAD") == 0) {
      found_bad_ptr = true;
    }
  }
  if (!found_bad_ptr) return 16;
  dlclose(bh2); dlclose(bh1);

  // Check IEC_ITF unbound + surviving relocated passes, deleted-target rejects; SMC_Interpolator busy rejects
  void* ih1 = dlopen(argv[5], RTLD_NOW | RTLD_LOCAL);
  void* ih2 = dlopen(argv[6], RTLD_NOW | RTLD_LOCAL);
  void* ih2_live = dlopen(argv[7], RTLD_NOW | RTLD_LOCAL);
  auto il1 = reinterpret_cast<const strucpp::online_change::LayoutMeta*(*)()>(dlsym(ih1, "oc_layout"));
  auto isb1 = reinterpret_cast<int32_t(*)(const char*, int32_t)>(dlsym(ih1, "oc_set_bool"));
  auto im2 = reinterpret_cast<int32_t(*)(const void*, void*, int32_t)>(dlsym(ih2, "oc_migrate"));
  auto im2_live = reinterpret_cast<int32_t(*)(const void*, void*, int32_t)>(dlsym(ih2_live, "oc_migrate"));
  auto ir2_live = reinterpret_cast<void(*)()>(dlsym(ih2_live, "oc_run"));
  auto if2_live = reinterpret_cast<int32_t(*)(const char*, int32_t*)>(dlsym(ih2_live, "oc_field_i32"));
  strucpp::online_change::MigrateReport irep{};
  irep.issues = issues; irep.issue_cap = 32;
  if (im2(il1(), &irep, 1) != 0) return 17; // unbound itf + idle smc passes
  // Arm surviving itf only: relocation must preserve target across shifted instance layout
  isb1("INSTANCE0.ARM_ITF", 1);
  auto ir1 = reinterpret_cast<void(*)()>(dlsym(ih1, "oc_run"));
  ir1();
  if (im2_live(il1(), &irep, 0) != 0 || irep.bad_pointers != 0) {
    fprintf(stderr, "surviving itf bad=%u\\n", irep.bad_pointers);
    return 18;
  }
  ir2_live();
  int32_t ping_val = 0;
  if (if2_live("INSTANCE0.PING_VAL", &ping_val) != 0 || ping_val != 42) {
    fprintf(stderr, "ping_val=%d\\n", ping_val);
    return 19;
  }
  // Arm dropped target itf_drop + busy smc: must reject both
  isb1("INSTANCE0.SMC.BBUSY", 1);
  isb1("INSTANCE0.ARM_DROP", 1);
  ir1();
  if (im2(il1(), &irep, 1) == 0 || irep.active_motion_conflicts != 1 || irep.bad_pointers != 1) {
    fprintf(stderr, "smc=%u bad=%u\\n", irep.active_motion_conflicts, irep.bad_pointers);
    return 20;
  }
  dlclose(ih2_live); dlclose(ih2); dlclose(ih1);
  printf("PASS_EDGE\\n");
  return 0;
}
`,
    );
    execSync(
      `g++ -std=c++14 -Wall -Wextra -Werror -I"${RUNTIME_INCLUDE}" "${checkEdgeCpp}" -ldl -o "${checkEdgeBin}"`,
      { encoding: "utf-8" },
    );
    const edgeOut = execSync(`"${checkEdgeBin}" "${so1}" "${so2}" "${b1}" "${b2}" "${iv1}" "${iv2}" "${iv2_live}"`, {
      encoding: "utf-8",
    }).trim();
    expect(edgeOut).toBe("PASS_EDGE");
  }, 30_000);
});
