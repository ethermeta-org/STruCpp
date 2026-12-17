// SPDX-License-Identifier: GPL-3.0-only
/**
 * End-to-end regression suite for STruCpp runtime & codegen hardening fixes:
 * #1 shared global INTERFACE / POINTER TO / __DELETE / global FB interface input
 * #2 string & wstring negative length/pos bounds (no unsigned wraparound) + wstring growing replace
 * #3 iec_new_array multiplication overflow guard
 * #4 FOR loop wraparound safety, dynamic negative/zero BY, single-eval TO, global loop counter
 * #5 EN := FALSE gating FB input writes, VAR_IN_OUT writeback, and => output captures
 * #6 ENUM/CHAR/STRING/WSTRING/SUBRANGE forcing preservation & GlobalVar lock-free atomics (C++14-clean)
 * #7 #line directive escaping, MEMCPY null fault, ADR/REF on CONSTANT rejection
 * #8 CURRENT_DT atomic override & STRUCPP_NO_WALL_CLOCK
 * #13 atomic scalar shared-global bit writes across threads
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compile } from "../../src/index.js";
import {
  hasGpp,
  RUNTIME_INCLUDE_PATH,
  cxxEnv,
} from "./test-helpers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;

const TASK = `
  RESOURCE res0 ON PLC
    TASK task0(INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM inst0 WITH task0 : main;
  END_RESOURCE
`;

describe("audit hardening: compiler diagnostics & codegen", () => {
  it("sanitizes quotes and newlines in #line directives", () => {
    const res = compile(
      `PROGRAM main
        VAR x : INT; END_VAR
        x := 1;
      END_PROGRAM`,
      {
        lineDirectives: true,
        lineDirectiveFileName: 'bad"name\n#include "/etc/passwd"\n.st',
      },
    );
    expect(res.errors).toEqual([]);
    expect(res.cppCode).not.toContain('\n#include "/etc/passwd"');
    expect(res.cppCode).toContain('\\"');
  });

  it("rejects ADR(), REF(), and REF_LINK() on CONSTANT variables", () => {
    const res = compile(`
      VAR_GLOBAL CONSTANT K_VAL : DINT := 42; END_VAR
      PROGRAM main
        VAR
          p : POINTER TO DINT;
          r : REF_TO DINT;
          r2 : REF_TO DINT;
        END_VAR
        p := ADR(K_VAL);
        r := REF(K_VAL);
        r2 := REF_LINK(K_VAL);
      END_PROGRAM
    `);
    expect(res.success).toBe(false);
    const msgs = res.errors.map((e) => e.message);
    expect(msgs.some((m) => m.includes("CONSTANT 'K_VAL' with ADR()"))).toBe(true);
    expect(msgs.some((m) => m.includes("CONSTANT 'K_VAL' with REF()"))).toBe(true);
    expect(msgs.some((m) => m.includes("CONSTANT 'K_VAL' with REF_LINK()"))).toBe(true);
  });

  it("emits atomic write_bit for scalar shared global bit assignments", () => {
    const res = compile(`
      VAR_GLOBAL g_word : WORD; END_VAR
      PROGRAM main
        g_word.3 := TRUE;
      END_PROGRAM
      CONFIGURATION cfg
        ${TASK}
      END_CONFIGURATION
    `);
    expect(res.errors).toEqual([]);
    expect(res.cppCode).toContain("(&strucpp::G_WORD)->write_bit(3u, static_cast<bool>(true));");
  });
});

describeIfGpp("audit hardening: C++ runtime & E2E", () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-audit-hardening-"));
  });

  afterAll(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  function compileAndRun(
    name: string,
    stSource: string,
    mainCpp: string,
    extraFlags = "-DSTRUCPP_THREADED -pthread -Wall -Wextra -Werror",
  ): string {
    const res = compile(stSource, { headerFileName: "generated.hpp" });
    expect(res.errors.map((e) => e.message)).toEqual([]);
    const dir = path.join(tempDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "generated.hpp"), res.headerCode);
    fs.writeFileSync(path.join(dir, "unit.cpp"), res.cppCode);
    fs.writeFileSync(path.join(dir, "main.cpp"), mainCpp);
    const bin = path.join(dir, "run");
    execSync(
      `g++ -std=c++17 -O2 ${extraFlags} -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" "${path.join(dir, "unit.cpp")}" "${path.join(dir, "main.cpp")}" -o "${bin}" 2>&1`,
      { encoding: "utf-8", env: cxxEnv },
    );
    return execSync(`"${bin}"`, { encoding: "utf-8", timeout: 20000 }).trim();
  }

  it("supports shared global INTERFACE, POINTER TO, __DELETE, and global FB interface inputs (#1)", () => {
    const st = `
      INTERFACE IAct
        METHOD Ping : DINT END_METHOD
      END_INTERFACE
      FUNCTION_BLOCK Impl IMPLEMENTS IAct
        VAR base : DINT := 40; END_VAR
        METHOD PUBLIC Ping : DINT
          Ping := base + 2;
        END_METHOD
      END_FUNCTION_BLOCK
      FUNCTION_BLOCK Runner
        VAR_INPUT act : IAct; END_VAR
        VAR_OUTPUT res : DINT; END_VAR
        res := act.Ping();
      END_FUNCTION_BLOCK
      VAR_GLOBAL
        g_itf : IAct;
        g_fb : Impl;
        g_runner : Runner;
        g_ptr : POINTER TO DINT;
      END_VAR
      PROGRAM main
        VAR
          v_itf : DINT;
          v_run : DINT;
          v_ptr : DINT;
          is_null : BOOL;
        END_VAR
        g_itf := g_fb;
        v_itf := g_itf.Ping();
        g_runner(act := g_fb, res => v_run);
        g_ptr := __NEW(DINT);
        g_ptr^ := 99;
        v_ptr := g_ptr^;
        __DELETE(g_ptr);
        is_null := g_ptr = 0;
      END_PROGRAM
      CONFIGURATION cfg
        ${TASK}
      END_CONFIGURATION
    `;
    const out = compileAndRun(
      "global-itf-ptr",
      st,
      `#include "generated.hpp"
#include <iostream>
int main() {
    strucpp::Program_MAIN p;
    p.run();
    std::cout << p.V_ITF.get() << " " << p.V_RUN.get() << " " << p.V_PTR.get() << " " << p.IS_NULL.get() << std::endl;
    return 0;
}`,
    );
    expect(out).toBe("42 42 99 1");
  });

  it("handles FOR type-max boundary, dynamic negative/zero BY, single-eval TO, and global counter (#4)", () => {
    const st = `
      VAR_GLOBAL g_i : INT; END_VAR
      PROGRAM main
        VAR
          s : SINT;
          cnt_max : DINT := 0;
          i : INT;
          step : INT := -2;
          sum_desc : DINT := 0;
          n : INT := 4;
          cnt_to : DINT := 0;
          z : INT := 0;
          cnt_zero : DINT := 0;
          sum_global : DINT := 0;
        END_VAR
        FOR s := 0 TO 127 DO
          cnt_max := cnt_max + 1;
        END_FOR;
        FOR i := 10 TO 2 BY step DO
          sum_desc := sum_desc + INT_TO_DINT(i);
        END_FOR;
        FOR i := 1 TO n DO
          cnt_to := cnt_to + 1;
          n := n + 1;
        END_FOR;
        FOR i := 1 TO 10 BY z DO
          cnt_zero := cnt_zero + 1;
        END_FOR;
        FOR g_i := 1 TO 5 DO
          sum_global := sum_global + INT_TO_DINT(g_i);
        END_FOR;
      END_PROGRAM
      CONFIGURATION cfg
        ${TASK}
      END_CONFIGURATION
    `;
    const out = compileAndRun(
      "for-safety",
      st,
      `#include "generated.hpp"
#include <iostream>
int main() {
    strucpp::Program_MAIN p;
    p.run();
    std::cout << p.CNT_MAX.get() << " " << p.SUM_DESC.get() << " "
              << p.CNT_TO.get() << " " << p.CNT_ZERO.get() << " "
              << p.SUM_GLOBAL.get() << std::endl;
    return 0;
}`,
    );
    expect(out).toBe("128 30 4 0 15");
  });

  it("gates FB input writes, VAR_IN_OUT writeback, and output capture on EN := FALSE (#5)", () => {
    const st = `
      FUNCTION_BLOCK Acc
        VAR_INPUT x : DINT; END_VAR
        VAR_IN_OUT io : DINT; END_VAR
        VAR_OUTPUT y : DINT; END_VAR
        y := x + 10;
        io := io + 1;
      END_FUNCTION_BLOCK
      VAR_GLOBAL g_acc : Acc; END_VAR
      PROGRAM main
        VAR
          l_acc : Acc;
          dst_l : DINT := 777;
          io_l : DINT := 5;
          eno_l : BOOL := TRUE;
          dst_g : DINT := 888;
          io_g : DINT := 6;
          eno_g : BOOL := TRUE;
        END_VAR
        l_acc(EN := FALSE, x := 99, io := io_l, y => dst_l, ENO => eno_l);
        g_acc(EN := FALSE, x := 99, io := io_g, y => dst_g, ENO => eno_g);
      END_PROGRAM
      CONFIGURATION cfg
        ${TASK}
      END_CONFIGURATION
    `;
    const out = compileAndRun(
      "en-false-fb",
      st,
      `#include "generated.hpp"
#include <iostream>
int main() {
    strucpp::Program_MAIN p;
    p.L_ACC.X = 1;
    p.L_ACC.Y = 11;
    strucpp::G_ACC.value.X = 2;
    strucpp::G_ACC.value.Y = 22;
    p.run();
    std::cout << p.L_ACC.X.get() << " " << p.DST_L.get() << " " << p.IO_L.get() << " " << p.ENO_L.get() << " "
              << strucpp::G_ACC.value.X.get() << " " << p.DST_G.get() << " " << p.IO_G.get() << " " << p.ENO_G.get() << std::endl;
    return 0;
}`,
    );
    expect(out).toBe("1 777 5 0 2 888 6 0");
  });

  it("verifies string/wstring negative bounds (#2), iec_new_array overflow (#3), forcing/atomics (#6), MEMCPY null (#7), CURRENT_DT (#8), and C++14 header cleanliness", () => {
    const cpp = path.join(tempDir, "runtime_checks.cpp");
    const bin = path.join(tempDir, "runtime_checks");
    fs.writeFileSync(
      cpp,
      `#define STRUCPP_THREADED 1
#define STRUCPP_NO_WALL_CLOCK 1
#include "iec_std_lib.hpp"
#include "iec_enum.hpp"
#include "iec_char.hpp"
#include "iec_subrange.hpp"
#include "iec_global.hpp"
#include "iec_memory.hpp"
#include <cassert>
#include <iostream>
#include <limits>
#include <stdexcept>

enum class Mode : int32_t { Off = 0, On = 1, Fault = 2 };

int main() {
    using namespace strucpp;

    // #2: negative lengths/positions on STRING and WSTRING never wrap or corrupt memory
    IECString<32> s("hello");
    assert(REPLACE(s, "X", -1, 2) == "hXello");
    assert(DELETE_STR(s, -2, 3) == "hello");
    assert(MID(s, -5, 2) == "");
    assert(LEFT(s, -3) == "");
    assert(RIGHT(s, -3) == "");
    assert(INSERT(s, "Z", -4) == "Zhello");

    IECWString<32> ws(u"ab");
    ws.replace(1, 1, u"XYZ");
    assert(ws == u"aXYZ");
    assert(WDELETE(ws, -2, 2) == u"aXYZ");
    assert(WREPLACE(ws, IECWString<32>(u"Q"), -1, 2) == u"aQXYZ");
    assert(WMID(ws, -5, 2) == u"");
    assert(WMID(ws, 2, 2) == u"XY");

    // #12: negative MEMCPY length is a safe no-op (does not wrap to size_t)
    assert(MEMCPY(IEC_ULINT(0), IEC_ULINT(0), -4).get() == 0);

    // #3: iec_new_array multiplication overflow returns nullptr
    int32_t* bad = iec_new_array<int32_t>(std::numeric_limits<std::size_t>::max() / 2u);
    assert(bad == nullptr);

    // #6: ENUM/CHAR/STRING/WSTRING/SUBRANGE forcing survives set() and operator=, GlobalVar stays lock-free
    IEC_ENUM_Var<Mode> e1(Mode::Off), e2(Mode::Fault);
    e1.force(Mode::On);
    e1 = e2;
    assert(e1.is_forced() && e1.get() == Mode::On && e1.get_underlying() == Mode::Off);
    e1.unforce();
    assert(!e1.is_forced() && e1.get() == Mode::Off);

    IECCharVar<CHAR_t> c1('A'), c2('Z');
    c1.force('F');
    c1 = c2;
    assert(c1.is_forced() && c1.get() == 'F' && c1.get_underlying() == 'A');

    IECStringVar<16> sv1("orig"), sv2("other");
    sv1.force("forced");
    sv1 = sv2;
    assert(sv1.is_forced() && sv1.get() == "forced" && sv1.get_underlying() == "orig");

    IECWStringVar<16> wv1(u"orig"), wv2(u"other");
    wv1.force(u"forced");
    wv1 = wv2;
    assert(wv1.is_forced() && wv1.get() == u"forced" && wv1.get_underlying() == u"orig");

    GlobalVar<IEC_ENUM_Var<Mode>> ge;
    GlobalVar<IECCharVar<CHAR_t>> gc;
    GlobalVar<IEC_SUBRANGE_Var<int16_t, 0, 100>> gs;
    static_assert(sizeof(ge) == sizeof(IEC_ENUM_Var<Mode>), "no mutex in GlobalVar<enum>");
    static_assert(sizeof(gc) == sizeof(IECCharVar<CHAR_t>), "no mutex in GlobalVar<char>");
    static_assert(sizeof(gs) == sizeof(IEC_SUBRANGE_Var<int16_t, 0, 100>), "no mutex in GlobalVar<subrange>");
    ge.write(Mode::On);
    assert(ge.read().get() == Mode::On);
    gc.write('K');
    assert(gc.read().get() == 'K');
    gs.write(static_cast<int16_t>(55));
    assert(gs.read().get().get() == 55);

    // #7: MEMCPY null pointer throws cleanly (n == 0 is a no-op)
    assert(MEMCPY(IEC_ULINT(0), IEC_ULINT(0), 0).get() == 0);
    bool caught = false;
    try {
        (void)MEMCPY(IEC_ULINT(0), IEC_ULINT(1234), 4);
    } catch (const std::runtime_error&) {
        caught = true;
    }
    assert(caught);

    // #8: CURRENT_DT atomic override + STRUCPP_NO_WALL_CLOCK fallback to monotonic time
    __CURRENT_TIME_NS = 777000;
    __set_current_dt_ns(0);
    assert(CURRENT_DT().get() == 777000);
    __set_current_dt_ns(1700000000000000000LL);
    assert(CURRENT_DT().get() == 1700000000000000000LL);

    std::cout << "OK" << std::endl;
    return 0;
}
`,
    );
    // Compile specifically under -std=gnu++14 to guarantee C++14 header cleanliness
    execSync(
      `g++ -std=gnu++14 -O2 -Wall -Wextra -Werror -pthread -I"${RUNTIME_INCLUDE_PATH}" "${cpp}" -o "${bin}" 2>&1`,
      { encoding: "utf-8", env: cxxEnv },
    );
    expect(execSync(`"${bin}"`, { encoding: "utf-8" }).trim()).toBe("OK");
  });

  it("performs atomic single-bit writes on shared scalar globals across two threads without lost bits (#13)", () => {
    const st = `
      VAR_GLOBAL g_bits : DWORD; END_VAR
      PROGRAM main
        VAR dummy : BOOL; END_VAR
        g_bits.0 := TRUE;
        g_bits.0 := FALSE;
        g_bits.0 := TRUE;
      END_PROGRAM
      CONFIGURATION cfg
        ${TASK}
      END_CONFIGURATION
    `;
    const out = compileAndRun(
      "atomic-bit-write",
      st,
      `#include "generated.hpp"
#include <iostream>
#include <thread>
int main() {
    using namespace strucpp;
    G_BITS.write(static_cast<DWORD_t>(0u));
    constexpr int ITERS = 200000;
    std::thread t0([] {
        for (int i = 0; i < ITERS; ++i) {
            G_BITS.write_bit(0u, true);
            G_BITS.write_bit(2u, (i & 1) != 0);
        }
        G_BITS.write_bit(0u, true);
        G_BITS.write_bit(2u, true);
    });
    std::thread t1([] {
        for (int i = 0; i < ITERS; ++i) {
            G_BITS.write_bit(1u, true);
            G_BITS.write_bit(3u, (i & 1) == 0);
        }
        G_BITS.write_bit(1u, true);
        G_BITS.write_bit(3u, true);
    });
    t0.join();
    t1.join();
    std::cout << G_BITS.read().get() << std::endl;
    return 0;
}`,
    );
    expect(out).toBe("15");
  });

  it("handles LINT max/min, ULINT > INT64_MAX, CONTINUE, and ST eval order in FOR loops (#4 review)", () => {
    const st = `
      FUNCTION Bump : DINT
        VAR_IN_OUT log : DINT; END_VAR
        VAR_INPUT tag : DINT; val : DINT; END_VAR
        log := log * 10 + tag;
        Bump := val;
      END_FUNCTION
      PROGRAM main
        VAR
          li : LINT;
          ul : ULINT;
          c1, c2, c3, c4, eval_log : DINT;
          i : DINT;
        END_VAR
        FOR li := 9223372036854775806 TO 9223372036854775807 DO
          c1 := c1 + 1;
        END_FOR;
        FOR li := -9223372036854775807 TO -9223372036854775808 BY -1 DO
          c2 := c2 + 1;
        END_FOR;
        FOR ul := 9223372036854775807 TO 9223372036854775809 DO
          c3 := c3 + 1;
        END_FOR;
        FOR i := Bump(eval_log, 1, 1) TO Bump(eval_log, 2, 4) BY Bump(eval_log, 3, 1) DO
          IF i = 2 THEN CONTINUE; END_IF;
          c4 := c4 + i;
        END_FOR;
      END_PROGRAM
      CONFIGURATION cfg
        ${TASK}
      END_CONFIGURATION
    `;
    const out = compileAndRun(
      "for-64bit-bounds",
      st,
      `#include "generated.hpp"
#include <iostream>
int main() {
    strucpp::Program_MAIN p;
    p.run();
    std::cout << p.C1.get() << "," << p.C2.get() << "," << p.C3.get()
              << "," << p.C4.get() << "," << p.EVAL_LOG.get() << std::endl;
    return 0;
}`,
    );
    expect(out).toBe("2,2,3,8,123");
  });

  it("writes ENO => shared global, EN-wrapped shared global LHS, VAR_EXTERNAL POINTER subscript, __QUERYINTERFACE, and enum/alias atomics (#5,#6,#7,#9,#15 review)", () => {
    const st = `
      TYPE Mode : (ModeOff := 0, ModeOn := 1); END_TYPE
      TYPE MyWord : WORD; END_TYPE
      INTERFACE IAct
        METHOD Ping : DINT
        END_METHOD
      END_INTERFACE
      FUNCTION_BLOCK Impl IMPLEMENTS IAct
        VAR_INPUT v : DINT; END_VAR
        METHOD Ping : DINT
          Ping := v;
        END_METHOD
      END_FUNCTION_BLOCK
      FUNCTION_BLOCK Runner
        VAR_INPUT act : IAct; END_VAR
        VAR_OUTPUT out_v : DINT; END_VAR
        out_v := act.Ping();
      END_FUNCTION_BLOCK
      FUNCTION DoubleIt : DINT
        VAR_INPUT x : DINT; END_VAR
        DoubleIt := x * 2;
      END_FUNCTION
      VAR_GLOBAL
        g_fb : Impl;
        g_itf : IAct;
        g_runner : Runner;
        g_mode : Mode;
        g_w : MyWord;
      END_VAR
      PROGRAM main
        VAR_EXTERNAL
          g_eno : BOOL;
          g_out : DINT;
          g_ptr : POINTER TO DINT;
        END_VAR
        VAR
          arr : ARRAY[0..3] OF DINT := [10, 20, 30, 40];
          q_ok : BOOL;
          ping1, ping2, elem2 : DINT;
        END_VAR
        g_out := DoubleIt(EN := TRUE, x := 21, ENO => g_eno);
        g_out := DoubleIt(EN := FALSE, x := 99, ENO => g_eno);
        g_ptr := ADR(arr[0]);
        g_ptr[2] := 333;
        elem2 := g_ptr[2];
        g_fb.v := 77;
        q_ok := __QUERYINTERFACE(g_fb, g_itf);
        ping1 := g_itf.Ping();
        g_runner(act := 0);
        ping2 := g_runner.out_v;
        g_mode := Mode.ModeOn;
        g_w.3 := TRUE;
      END_PROGRAM
      CONFIGURATION cfg
        VAR_GLOBAL
          g_eno : BOOL := TRUE;
          g_out : DINT := 0;
          g_ptr : POINTER TO DINT;
        END_VAR
        ${TASK}
      END_CONFIGURATION
    `;
    const compiled = compile(st);
    expect(compiled.errors).toEqual([]);
    expect(compiled.cppCode).toContain("(&strucpp::G_MODE)->write(");
    expect(compiled.cppCode).toContain("(&strucpp::G_W)->write_bit(3u,");
    expect(compiled.cppCode).toContain("auto* __itf_p = (");

    const out = compileAndRun(
      "review-shared-globals-e2e",
      st,
      `#include "generated.hpp"
#include <iostream>
int main() {
    strucpp::Configuration_CFG cfg;
    cfg.INST0.run();
    std::cout << (strucpp::G_ENO.read().get() ? 1 : 0) << ","
              << strucpp::G_OUT.read().get() << ","
              << cfg.INST0.ELEM2.get() << ","
              << (cfg.INST0.Q_OK.get() ? 1 : 0) << ","
              << cfg.INST0.PING1.get() << ","
              << cfg.INST0.PING2.get() << ","
              << static_cast<int>(strucpp::G_MODE.read().get().get()) << ","
              << strucpp::G_W.read() << std::endl;
    return 0;
}`,
    );
    expect(out).toBe("0,42,333,1,77,0,1,8");
  });

  it("rejects REF= and ADR(THIS.K) on CONSTANT symbols (#11 review)", () => {
    const res1 = compile(`
      PROGRAM P
        VAR CONSTANT K : DINT := 42; END_VAR
        VAR r : REF_TO DINT; END_VAR
        r REF= K;
      END_PROGRAM
    `);
    expect(res1.success).toBe(false);
    expect(res1.errors.some((e) => /CONSTANT/.test(e.message))).toBe(true);

    const res2 = compile(`
      FUNCTION_BLOCK FB
        VAR CONSTANT K : DINT := 7; END_VAR
        VAR p : POINTER TO DINT; END_VAR
        p := ADR(THIS.K);
      END_FUNCTION_BLOCK
    `);
    expect(res2.success).toBe(false);
    expect(res2.errors.some((e) => /CONSTANT/.test(e.message))).toBe(true);
  });
});
