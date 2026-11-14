import { describe, it, expect } from "vitest";
import { parse } from "../../src/index.js";
import type {
  AssignmentStatement,
  FunctionCallExpression,
  MethodCallExpression,
} from "../../src/frontend/ast.js";

function assignment(src: string): AssignmentStatement {
  const parsed = parse(`PROGRAM Main VAR x : INT; END_VAR ${src} END_PROGRAM`);
  expect(parsed.errors).toEqual([]);
  const stmt = parsed.ast!.programs[0]!.body[0];
  expect(stmt?.kind).toBe("AssignmentStatement");
  return stmt as AssignmentStatement;
}

describe("call result field", () => {
  it("parses Fn().field as a function call plus a result field", () => {
    const stmt = assignment("x := GetLibVersion().uiMajor;");
    const call = stmt.value as FunctionCallExpression;
    expect(call.kind).toBe("FunctionCallExpression");
    expect(call.functionName).toBe("GETLIBVERSION");
    expect(call.resultFields).toEqual(["UIMAJOR"]);
  });

  it("parses NS.Fn().field as a qualified call plus a result field", () => {
    const stmt = assignment("x := CBML.GetLibVersion().uiMajor;");
    const call = stmt.value as FunctionCallExpression;
    expect(call.kind).toBe("FunctionCallExpression");
    expect(call.functionName).toBe("CBML.GETLIBVERSION");
    expect(call.resultFields).toEqual(["UIMAJOR"]);
  });

  it("parses a subscript after a result field", () => {
    const stmt = assignment("x := Get().arr[0].n;");
    const call = stmt.value as FunctionCallExpression;
    expect(call.kind).toBe("FunctionCallExpression");
    expect(call.resultFields).toEqual(["ARR", "N"]);
    expect(call.resultIndexes?.[0]?.[0]?.[0]?.kind).toBe("LiteralExpression");
    expect(call.resultIndexes?.[1]).toEqual([]);
  });

  it("keeps a chained method call distinct from a result field", () => {
    const chained = assignment("x := inst.Start().Code();");
    const call = chained.value as MethodCallExpression;
    expect(call.kind).toBe("MethodCallExpression");
    expect(call.methodName).toBe("CODE");
    expect(call.resultFields).toBeUndefined();

    const field = assignment("x := inst.Start().uiMajor;");
    const direct = field.value as FunctionCallExpression;
    expect(direct.kind).toBe("FunctionCallExpression");
    expect(direct.functionName).toBe("INST.START");
    expect(direct.resultFields).toEqual(["UIMAJOR"]);
  });
});
