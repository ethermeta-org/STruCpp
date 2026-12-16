// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Library Loader
 *
 * Loads library manifests and registers their symbols into the symbol tables
 * for cross-library function resolution.
 */

import type {
  LibraryFunctionEntry,
  LibraryInterfaceEntry,
  LibraryManifest,
  LibraryMethodEntry,
  LibraryPropertyEntry,
  LibraryTypeEntry,
  LibraryTypeRef,
  LibraryVarType,
  StlibArchive,
} from "./library-manifest.js";
import {
  HEADER_NAME_RE,
  STLIB_INTERNAL_FORMAT_VERSION,
} from "./library-manifest.js";
import type { LibraryRequirement } from "./library-manifest.js";
import type {
  AnySymbol,
  SymbolTables,
  VariableSymbol,
} from "../semantic/symbol-table.js";
import { DuplicateSymbolError } from "../semantic/symbol-table.js";
import type {
  ElementaryType,
  EnumDefinition,
  EnumType,
  Expression,
  FunctionBlockDeclaration,
  IECType,
  InterfaceDeclaration,
  MethodDeclaration,
  PropertyDeclaration,
  ReferenceKind,
  StructDefinition,
  StructType,
  TypeReference,
  VarBlock,
  VarBlockType,
  VarDeclaration,
} from "../frontend/ast.js";
import { createDefaultSourceSpan } from "../frontend/ast.js";
import { parse as parseSource } from "../frontend/parser.js";
import { buildAST } from "../frontend/ast-builder.js";
import { ELEMENTARY_TYPES } from "../semantic/type-utils.js";

/**
 * Error thrown when a library manifest fails validation.
 */
export class LibraryManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LibraryManifestError";
  }
}

/** Build a TypeReference AST node from a manifest variable entry. The
 *  reference preserves the metadata downstream consumers (codegen,
 *  debug-table-gen) need to recurse into nested types. */
function makeTypeRef(v: LibraryTypeRef): TypeReference {
  // Archive JSON is external input: keep only kinds the compiler writes.
  const referenceKind: ReferenceKind = isReferenceKind(v.referenceKind)
    ? v.referenceKind
    : "none";
  const ref: TypeReference = {
    kind: "TypeReference",
    sourceSpan: createDefaultSourceSpan(),
    name: v.type,
    isReference: referenceKind !== "none",
    referenceKind,
  };
  if (v.arrayDimensions) ref.arrayDimensions = v.arrayDimensions;
  if (v.elementTypeName) ref.elementTypeName = v.elementTypeName;
  if (v.elementMaxLength !== undefined)
    ref.elementMaxLength = v.elementMaxLength;
  if (v.maxLength !== undefined) ref.maxLength = v.maxLength;
  if (v.elementReferenceChain) {
    ref.elementReferenceChain = v.elementReferenceChain.filter(isReferenceKind);
  }
  if (v.referenceChain) {
    ref.referenceChain = v.referenceChain.filter(isReferenceKind);
  }
  return ref;
}

function isReferenceKind(
  kind: unknown,
): kind is "pointer_to" | "ref_to" | "reference_to" {
  return kind === "pointer_to" || kind === "ref_to" || kind === "reference_to";
}

/** Create a VariableSymbol from a library variable entry. The synthesized
 *  VarDeclaration carries the real TypeReference so AST-walking consumers
 *  (debug-table-gen) can recurse uniformly across user-defined and
 *  library-defined function blocks. */
/**
 * The AST definition a library type is registered under.
 *
 * A struct that exported its fields gets a real `StructDefinition`, so anything
 * walking the type — the debug table above all — can descend into its members.
 * An enumeration that exported its members gets an `EnumDefinition` (names and
 * base type; values stay in the library's C++), so it is debugged like a local one.
 * Everything else keeps the historical self-referential `TypeReference`, which
 * the walk reads as "opaque library type": an alias points at its base, and a
 * struct without exported fields genuinely has nothing to descend into.
 */
function buildLibraryTypeDefinition(
  t: LibraryTypeEntry,
): StructDefinition | EnumDefinition | TypeReference {
  if (t.kind === "enum" && t.members !== undefined) {
    return {
      kind: "EnumDefinition",
      sourceSpan: createDefaultSourceSpan(),
      ...(t.baseType !== undefined
        ? {
            baseType: {
              kind: "TypeReference" as const,
              sourceSpan: createDefaultSourceSpan(),
              name: t.baseType,
              isReference: false,
              referenceKind: "none" as const,
            },
          }
        : {}),
      members: t.members.map((m) => ({
        kind: "EnumMember" as const,
        sourceSpan: createDefaultSourceSpan(),
        name: m.name,
        ...(m.attributes !== undefined ? { attributes: m.attributes } : {}),
      })),
    };
  }
  if (t.kind === "struct" && t.fields && t.fields.length > 0) {
    return {
      kind: "StructDefinition",
      sourceSpan: createDefaultSourceSpan(),
      fields: t.fields.map((f) => ({
        kind: "VarDeclaration" as const,
        sourceSpan: createDefaultSourceSpan(),
        names: [f.name],
        ...(f.attributes !== undefined ? { attributes: f.attributes } : {}),
        type: makeTypeRef(f),
      })),
    };
  }
  if (t.kind === "alias" && t.aliasOf !== undefined)
    return makeTypeRef(t.aliasOf);
  return {
    kind: "TypeReference",
    sourceSpan: createDefaultSourceSpan(),
    name: t.baseType ?? t.name,
    isReference: false,
    referenceKind: "none",
  };
}

/**
 * Parses default value texts as initial values, in one parse; undefined when any of them is not exactly one ST
 * expression (a text that closes the generated declaration and adds its own is refused).
 */
function parseInitialValues(
  texts: readonly string[],
): Array<Expression | undefined> | undefined {
  if (texts.length === 0) return [];
  const lines = texts.map((t, i) => `  __D${i} : DINT := ${t};`);
  const parsed = parseSource(
    `PROGRAM __DEFAULTS\nVAR\n${lines.join("\n")}\nEND_VAR\nEND_PROGRAM\n`,
  );
  if (parsed.cst === null || parsed.errors.length > 0) return undefined;
  const ast = buildAST(parsed.cst);
  const others =
    ast.functions.length +
    ast.functionBlocks.length +
    ast.interfaces.length +
    ast.types.length +
    ast.configurations.length +
    ast.globalVarBlocks.length;
  const program = ast.programs[0];
  if (ast.programs.length !== 1 || others > 0 || program === undefined)
    return undefined;
  if (program.varBlocks.length !== 1 || program.body.length > 0)
    return undefined;
  const decls = program.varBlocks[0]?.declarations ?? [];
  const exact =
    decls.length === texts.length &&
    decls.every(
      (d, i) =>
        d.names.length === 1 &&
        d.names[0]?.toUpperCase() === `__D${i}` &&
        d.initialValue !== undefined,
    );
  return exact ? decls.map((d) => d.initialValue) : undefined;
}

/** The parameters of `vars` whose default value text is not an ST expression. */
function unparsableDefaults<V extends { name: string; initialValue?: string }>(
  vars: readonly V[],
): V[] {
  const withDefault = vars.filter((v) => v.initialValue !== undefined);
  if (parseInitialValues(withDefault.map((v) => v.initialValue ?? "")))
    return [];
  return withDefault.filter(
    (v) => parseInitialValues([v.initialValue ?? ""]) === undefined,
  );
}

/**
 * The default values of `vars` parsed back into expressions, in one parse: a caller of a library method fills the
 * inputs it omits with them. A default that is not an ST expression refuses the archive.
 */
function parseDefaults(
  vars: readonly LibraryVarType[],
): Map<LibraryVarType, Expression> {
  const out = new Map<LibraryVarType, Expression>();
  const withDefault = vars.filter((v) => v.initialValue !== undefined);
  const values = parseInitialValues(
    withDefault.map((v) => v.initialValue ?? ""),
  );
  if (values === undefined) {
    const bad = unparsableDefaults(withDefault)[0];
    throw new LibraryManifestError(
      `Invalid library manifest: the default value '${bad?.initialValue ?? ""}' of parameter '${bad?.name ?? ""}' is not an ST expression`,
    );
  }
  withDefault.forEach((v, i) => {
    const value = values[i];
    if (value !== undefined) out.set(v, value);
  });
  return out;
}

/** A var block of library variables, as a declaration holds them. */
function makeVarBlock(
  blockType: VarBlockType,
  vars: LibraryVarType[],
  defaults?: ReadonlyMap<LibraryVarType, Expression>,
  isConstant = false,
): VarBlock {
  return {
    kind: "VarBlock",
    sourceSpan: createDefaultSourceSpan(),
    blockType,
    isConstant,
    isRetain: false,
    isNonRetain: false,
    declarations: vars.map((v): VarDeclaration => {
      const initialValue = defaults?.get(v);
      return {
        kind: "VarDeclaration",
        sourceSpan: createDefaultSourceSpan(),
        names: [v.name],
        type: makeTypeRef(v),
        ...(v.attributes !== undefined ? { attributes: v.attributes } : {}),
        ...(initialValue !== undefined ? { initialValue } : {}),
      };
    }),
  };
}

type ParameterDirection =
  LibraryFunctionEntry["parameters"][number]["direction"];

/** The direction of a library function parameter as the block that declares it. */
const PARAMETER_BLOCKS: Readonly<Record<ParameterDirection, VarBlockType>> = {
  input: "VAR_INPUT",
  output: "VAR_OUTPUT",
  inout: "VAR_IN_OUT",
};

/** A manifest parameter as a library variable, for {@link makeVarBlock}. */
function parameterVar(
  p: LibraryFunctionEntry["parameters"][number],
): LibraryVarType {
  return {
    name: p.name,
    type: p.type,
    ...(p.attributes !== undefined ? { attributes: p.attributes } : {}),
    ...(p.initialValue !== undefined ? { initialValue: p.initialValue } : {}),
  };
}

/**
 * Parameters as var blocks, one per run of the same direction so the declaration order (the C++ signature's order)
 * is kept, with the defaults parsed back: a caller binds named arguments and fills the inputs it omits from them. A
 * default that is not an ST expression refuses the archive.
 */
function parameterVarBlocks(
  params: ReadonlyArray<{ direction: ParameterDirection; v: LibraryVarType }>,
): VarBlock[] {
  const defaults = parseDefaults(params.map((p) => p.v));
  const blocks: VarBlock[] = [];
  let run: LibraryVarType[] = [];
  let runType: VarBlockType | undefined;
  for (const { direction, v } of params) {
    const blockType = PARAMETER_BLOCKS[direction];
    if (blockType !== runType && runType !== undefined) {
      blocks.push(makeVarBlock(runType, run, defaults));
      run = [];
    }
    runType = blockType;
    run.push(v);
  }
  if (runType !== undefined) blocks.push(makeVarBlock(runType, run, defaults));
  return blocks;
}

/** The parameters of a library function as var blocks, in declaration order (see {@link parameterVarBlocks}). */
export function libraryFunctionVarBlocks(fn: LibraryFunctionEntry): VarBlock[] {
  return parameterVarBlocks(
    fn.parameters.map((p) => ({ direction: p.direction, v: parameterVar(p) })),
  );
}

/**
 * A library method's parameters in declaration order: the order of `parameters`, each with its full type from the
 * grouped lists; an archive without `parameters` gives the inputs, then the outputs, then the in-outs.
 */
function methodParameters(
  m: LibraryMethodEntry,
): Array<{ direction: ParameterDirection; v: LibraryVarType }> {
  const grouped = [
    ...m.inputs.map((v) => ({ direction: "input" as const, v })),
    ...m.outputs.map((v) => ({ direction: "output" as const, v })),
    ...m.inouts.map((v) => ({ direction: "inout" as const, v })),
  ];
  if (m.parameters === undefined) return grouped;
  return m.parameters.map((p) => {
    const upper = p.name.toUpperCase();
    return (
      grouped.find(
        (g) => g.direction === p.direction && g.v.name.toUpperCase() === upper,
      ) ?? { direction: p.direction, v: parameterVar(p) }
    );
  });
}

/** A library method as a declaration without a body: enough to call, override and check access. */
function makeMethod(m: LibraryMethodEntry): MethodDeclaration {
  return {
    kind: "MethodDeclaration",
    sourceSpan: createDefaultSourceSpan(),
    name: m.name,
    ...(m.attributes !== undefined ? { attributes: m.attributes } : {}),
    visibility: m.visibility,
    isAbstract: m.isAbstract === true,
    isFinal: m.isFinal === true,
    isOverride: m.isOverride === true,
    ...(m.returnType ? { returnType: makeTypeRef(m.returnType) } : {}),
    varBlocks: parameterVarBlocks(methodParameters(m)),
    body: [],
  };
}

/** A library property with empty accessors for the ones it has. */
function makeProperty(p: LibraryPropertyEntry): PropertyDeclaration {
  return {
    kind: "PropertyDeclaration",
    sourceSpan: createDefaultSourceSpan(),
    name: p.name,
    ...(p.attributes !== undefined ? { attributes: p.attributes } : {}),
    type: makeTypeRef(p.type),
    visibility: p.visibility,
    ...(p.getter ? { getter: [] } : {}),
    ...(p.setter ? { setter: [] } : {}),
  };
}

/**
 * The declaration a library function block is registered under: its variables, so a derived block can use what it
 * inherits, and its methods and properties when the archive exports them.
 */
function makeFunctionBlockDeclaration(
  fb: LibraryManifest["functionBlocks"][0],
): FunctionBlockDeclaration {
  const constants = (fb.locals ?? []).filter((v) => v.readOnly === true);
  return {
    kind: "FunctionBlockDeclaration",
    sourceSpan: createDefaultSourceSpan(),
    name: fb.name,
    isAbstract: fb.isAbstract === true,
    isFinal: fb.isFinal === true,
    ...(fb.attributes !== undefined ? { attributes: fb.attributes } : {}),
    ...(fb.extends !== undefined ? { extends: fb.extends } : {}),
    ...(fb.implements !== undefined ? { implements: fb.implements } : {}),
    varBlocks: [
      makeVarBlock("VAR_INPUT", fb.inputs),
      makeVarBlock("VAR_OUTPUT", fb.outputs),
      makeVarBlock("VAR_IN_OUT", fb.inouts),
      makeVarBlock(
        "VAR",
        (fb.locals ?? []).filter((v) => v.readOnly !== true),
      ),
      makeVarBlock("VAR", constants, parseDefaults(constants), true),
    ].filter((b) => b.declarations.length > 0),
    methods: (fb.methods ?? []).map(makeMethod),
    properties: (fb.properties ?? []).map(makeProperty),
    body: [],
  };
}

/**
 * A library's interfaces as declarations, marked with the library's name, which is also the file their diagnostics
 * report. The compiler adds them to the consuming unit so every interface check sees them; their C++ comes from the
 * library's chunks, not the consumer's code.
 */
export function libraryInterfaceDeclarations(
  manifest: LibraryManifest,
): InterfaceDeclaration[] {
  const sourceSpan = { ...createDefaultSourceSpan(), file: manifest.name };
  const entries = manifest.interfaces ?? [];
  const localNames = new Set(entries.map((entry) => entry.name.toUpperCase()));
  const namespace = manifest.namespace;
  const one = (
    entry: LibraryInterfaceEntry,
    name: string,
    extendsNames: string[] | undefined,
  ): InterfaceDeclaration => ({
    kind: "InterfaceDeclaration",
    sourceSpan,
    name,
    ...(entry.attributes !== undefined ? { attributes: entry.attributes } : {}),
    ...(extendsNames !== undefined && extendsNames.length > 0
      ? { extends: extendsNames }
      : {}),
    methods: entry.methods.map((m) => ({ ...makeMethod(m), sourceSpan })),
    properties: entry.properties.map((p) => ({
      ...makeProperty(p),
      sourceSpan,
    })),
    library: manifest.name,
  });
  const decls: InterfaceDeclaration[] = [];
  for (const entry of entries) {
    decls.push(one(entry, entry.name, entry.extends));
    if (namespace.length === 0) continue;
    const qualifiedExtends = entry.extends?.map((parent) => {
      if (parent.includes(".")) return parent;
      if (localNames.has(parent.toUpperCase())) return `${namespace}.${parent}`;
      return parent;
    });
    decls.push(one(entry, `${namespace}.${entry.name}`, qualifiedExtends));
  }
  return decls;
}

function makeVarSymbol(
  v: LibraryVarType,
  direction: "input" | "output" | "inout" | "local",
): VariableSymbol {
  const varType: ElementaryType = ELEMENTARY_TYPES[v.type.toUpperCase()] ?? {
    typeKind: "elementary",
    name: v.type,
    sizeBits: 0,
  };
  const declaration: VarDeclaration = {
    kind: "VarDeclaration",
    sourceSpan: createDefaultSourceSpan(),
    names: [v.name],
    type: makeTypeRef(v),
    ...(v.attributes !== undefined ? { attributes: v.attributes } : {}),
  };
  return {
    name: v.name,
    kind: "variable",
    type: varType,
    declaration,
    isInput: direction === "input",
    isOutput: direction === "output",
    isInOut: direction === "inout",
    isExternal: false,
    isGlobal: false,
    // A `VAR RETAIN` inside the library is retained in every instance of the
    // block, whatever the instance's own qualifier — so the manifest's flag
    // travels onto the symbol rather than being re-derived at the use site.
    isRetain: v.retain === true,
    ...(v.persistent === true ? { isPersistent: true } : {}),
    ...(v.nonRetain === true ? { isNonRetain: true } : {}),
    // Only present when the library's codegen mangled the member; the walk
    // prefers it over re-deriving the rule against the wrong unit.
    ...(v.cppName !== undefined ? { cppName: v.cppName } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const VISIBILITIES: readonly string[] = [
  "PUBLIC",
  "PRIVATE",
  "PROTECTED",
  "INTERNAL",
];

/**
 * The manifest's `headers`, each emitted as `#include "<name>"` into every program using the library: refused unless
 * every entry is a plain file name, so an archive cannot splice code into the consumer's build.
 */
function validateHeaders(headers: unknown): string[] {
  if (headers === undefined) return [];
  if (!Array.isArray(headers)) {
    throw new LibraryManifestError(
      "Invalid library manifest: headers must be an array",
    );
  }
  return headers.map((h: unknown, i) => {
    if (typeof h !== "string" || !HEADER_NAME_RE.test(h)) {
      throw new LibraryManifestError(
        `Invalid library manifest: headers[${i}] must be a relative file name without '.' or '..' segments (letters, digits, '.', '/', '-', '_', '+')`,
      );
    }
    return h;
  });
}

/**
 * Refuses malformed descriptive fields of an entry: `attributes` must be a list of named attribute pragmas, and
 * `displayName`, `initialValue` and `value` strings.
 */
function validateDescription(owner: unknown, where: string): void {
  if (!isRecord(owner)) return;
  for (const key of ["displayName", "initialValue", "value"] as const) {
    if (owner[key] !== undefined && typeof owner[key] !== "string") {
      throw new LibraryManifestError(
        `Invalid library manifest: ${where}.${key} must be a string`,
      );
    }
  }
  if (owner.attributes === undefined) return;
  if (!Array.isArray(owner.attributes)) {
    throw new LibraryManifestError(
      `Invalid library manifest: ${where}.attributes must be an array`,
    );
  }
  owner.attributes.forEach((a: unknown, k) => {
    if (
      !isRecord(a) ||
      typeof a.name !== "string" ||
      a.name === "" ||
      (a.value !== undefined && typeof a.value !== "string")
    ) {
      throw new LibraryManifestError(
        `Invalid library manifest: ${where}.attributes[${k}] must have a non-empty string name and an optional string value`,
      );
    }
  });
}

/**
 * Refuses a malformed `parameters` list of a method: when present, an array of entries with a non-empty string name,
 * a string type and an input, output or inout direction.
 */
function validateMethodParameters(parameters: unknown, at: string): void {
  if (parameters === undefined) return;
  if (!Array.isArray(parameters)) {
    throw new LibraryManifestError(
      `Invalid library manifest: ${at}.parameters must be an array`,
    );
  }
  parameters.forEach((p: unknown, k) => {
    if (
      !isRecord(p) ||
      typeof p.name !== "string" ||
      p.name === "" ||
      typeof p.type !== "string" ||
      typeof p.direction !== "string" ||
      !Object.hasOwn(PARAMETER_BLOCKS, p.direction)
    ) {
      throw new LibraryManifestError(
        `Invalid library manifest: ${at}.parameters[${k}] must have a non-empty string name, a string type and an input, output or inout direction`,
      );
    }
    validateDescription(p, `${at}.parameters[${k}]`);
  });
}

/**
 * Checks the `methods` and `properties` of an exported block or interface (required for an interface, optional for
 * a block): arrays of named entries with a known visibility, methods with their three parameter lists.
 */
function validateMembers(
  owner: Record<string, unknown>,
  where: string,
  required: boolean,
): void {
  for (const key of ["methods", "properties"] as const) {
    const list = owner[key];
    if (list === undefined && !required) continue;
    if (!Array.isArray(list)) {
      throw new LibraryManifestError(
        `Invalid library manifest: ${where}.${key} must be an array`,
      );
    }
    list.forEach((m: unknown, j) => {
      const at = `${where}.${key}[${j}]`;
      if (!isRecord(m) || typeof m.name !== "string" || m.name === "") {
        throw new LibraryManifestError(
          `Invalid library manifest: ${at}.name must be a non-empty string`,
        );
      }
      validateDescription(m, at);
      if (
        typeof m.visibility !== "string" ||
        !VISIBILITIES.includes(m.visibility)
      ) {
        throw new LibraryManifestError(
          `Invalid library manifest: ${at}.visibility must be PUBLIC, PRIVATE, PROTECTED or INTERNAL`,
        );
      }
      if (key === "methods") {
        for (const params of ["inputs", "outputs", "inouts"] as const) {
          const vars = m[params];
          if (!Array.isArray(vars)) {
            throw new LibraryManifestError(
              `Invalid library manifest: ${at}.${params} must be an array`,
            );
          }
          vars.forEach((v: unknown, k) => {
            if (!isRecord(v) || typeof v.name !== "string" || v.name === "") {
              throw new LibraryManifestError(
                `Invalid library manifest: ${at}.${params}[${k}].name must be a non-empty string`,
              );
            }
            validateDescription(v, `${at}.${params}[${k}]`);
          });
          const bad = unparsableDefaults(
            vars.filter(isRecord).map((v) => ({
              name: String(v.name),
              ...(typeof v.initialValue === "string"
                ? { initialValue: v.initialValue }
                : {}),
            })),
          )[0];
          if (bad !== undefined) {
            throw new LibraryManifestError(
              `Invalid library manifest: ${at}.${params}: the default value '${bad.initialValue ?? ""}' of parameter '${bad.name}' is not an ST expression`,
            );
          }
        }
        validateMethodParameters(m.parameters, at);
      } else if (typeof m.type !== "object" || m.type === null) {
        throw new LibraryManifestError(
          `Invalid library manifest: ${at}.type must be an object`,
        );
      }
    });
  }
}

/**
 * Load a library manifest from a JSON object.
 * Validates required fields and structure.
 * (In production, this would read from a .stlib.json file on disk.)
 *
 * @throws {LibraryManifestError} if required fields are missing or invalid
 */
export function loadLibraryManifest(json: unknown): LibraryManifest {
  if (json === null || json === undefined || typeof json !== "object") {
    throw new LibraryManifestError(
      "Invalid library manifest: expected a JSON object",
    );
  }

  const obj = json as Record<string, unknown>;

  // Validate required top-level fields
  const name = obj.name;
  if (typeof name !== "string" || name.length === 0) {
    throw new LibraryManifestError(
      "Invalid library manifest: 'name' must be a non-empty string",
    );
  }
  const version = obj.version;
  if (typeof version !== "string" || version.length === 0) {
    throw new LibraryManifestError(
      "Invalid library manifest: 'version' must be a non-empty string",
    );
  }
  const namespace = obj.namespace;
  if (typeof namespace !== "string" || namespace.length === 0) {
    throw new LibraryManifestError(
      "Invalid library manifest: 'namespace' must be a non-empty string",
    );
  }

  // Validate functions array
  const functions: LibraryManifest["functions"] = [];
  if (Array.isArray(obj.functions)) {
    for (let i = 0; i < obj.functions.length; i++) {
      const fn = obj.functions[i] as Record<string, unknown>;
      if (typeof fn.name !== "string" || fn.name.length === 0) {
        throw new LibraryManifestError(
          `Invalid library manifest: functions[${i}].name must be a non-empty string`,
        );
      }
      if (typeof fn.returnType !== "string" || fn.returnType.length === 0) {
        throw new LibraryManifestError(
          `Invalid library manifest: functions[${i}].returnType must be a non-empty string`,
        );
      }
      if (!Array.isArray(fn.parameters)) {
        throw new LibraryManifestError(
          `Invalid library manifest: functions[${i}].parameters must be an array`,
        );
      }
      validateDescription(fn, `functions[${i}]`);
      fn.parameters.forEach((param: unknown, k) =>
        validateDescription(param, `functions[${i}].parameters[${k}]`),
      );
      functions.push(fn as unknown as LibraryManifest["functions"][0]);
    }
  }

  // Validate function blocks array
  const functionBlocks: LibraryManifest["functionBlocks"] = [];
  if (Array.isArray(obj.functionBlocks)) {
    for (let i = 0; i < obj.functionBlocks.length; i++) {
      const fb = obj.functionBlocks[i] as Record<string, unknown>;
      if (typeof fb.name !== "string" || fb.name.length === 0) {
        throw new LibraryManifestError(
          `Invalid library manifest: functionBlocks[${i}].name must be a non-empty string`,
        );
      }
      if (!Array.isArray(fb.inputs)) {
        throw new LibraryManifestError(
          `Invalid library manifest: functionBlocks[${i}].inputs must be an array`,
        );
      }
      if (!Array.isArray(fb.outputs)) {
        throw new LibraryManifestError(
          `Invalid library manifest: functionBlocks[${i}].outputs must be an array`,
        );
      }
      if (!Array.isArray(fb.inouts)) {
        throw new LibraryManifestError(
          `Invalid library manifest: functionBlocks[${i}].inouts must be an array`,
        );
      }
      validateMembers(fb, `functionBlocks[${i}]`, false);
      validateDescription(fb, `functionBlocks[${i}]`);
      for (const list of ["inputs", "outputs", "inouts", "locals"] as const) {
        const vars = fb[list];
        if (!Array.isArray(vars)) continue;
        vars.forEach((v: unknown, k) =>
          validateDescription(v, `functionBlocks[${i}].${list}[${k}]`),
        );
      }
      functionBlocks.push(
        fb as unknown as LibraryManifest["functionBlocks"][0],
      );
    }
  }

  // Validate types array
  const types: LibraryManifest["types"] = [];
  if (Array.isArray(obj.types)) {
    for (let i = 0; i < obj.types.length; i++) {
      const t = obj.types[i] as Record<string, unknown>;
      if (typeof t.name !== "string" || t.name.length === 0) {
        throw new LibraryManifestError(
          `Invalid library manifest: types[${i}].name must be a non-empty string`,
        );
      }
      if (
        typeof t.kind !== "string" ||
        !["struct", "enum", "alias"].includes(t.kind)
      ) {
        throw new LibraryManifestError(
          `Invalid library manifest: types[${i}].kind must be "struct", "enum", or "alias"`,
        );
      }
      if (
        t.aliasOf !== undefined &&
        (!isRecord(t.aliasOf) || typeof t.aliasOf.type !== "string")
      ) {
        throw new LibraryManifestError(
          `Invalid library manifest: types[${i}].aliasOf must be a type reference`,
        );
      }
      if (t.fields !== undefined && !Array.isArray(t.fields)) {
        throw new LibraryManifestError(
          `Invalid library manifest: types[${i}].fields must be an array`,
        );
      }
      validateDescription(t, `types[${i}]`);
      if (Array.isArray(t.fields)) {
        t.fields.forEach((f: unknown, k) =>
          validateDescription(f, `types[${i}].fields[${k}]`),
        );
      }
      if (t.members !== undefined) {
        if (!Array.isArray(t.members)) {
          throw new LibraryManifestError(
            `Invalid library manifest: types[${i}].members must be an array`,
          );
        }
        t.members.forEach((member: unknown, k) => {
          if (
            !isRecord(member) ||
            typeof member.name !== "string" ||
            member.name === ""
          ) {
            throw new LibraryManifestError(
              `Invalid library manifest: types[${i}].members[${k}].name must be a non-empty string`,
            );
          }
          validateDescription(member, `types[${i}].members[${k}]`);
        });
      }
      types.push(t as unknown as LibraryManifest["types"][0]);
    }
  }

  // Exported global variables (optional — archives compiled before globals
  // were exported simply omit the field).
  const globals: NonNullable<LibraryManifest["globals"]> = [];
  if (Array.isArray(obj.globals)) {
    for (let i = 0; i < obj.globals.length; i++) {
      const g = obj.globals[i] as Record<string, unknown>;
      if (typeof g.name !== "string" || g.name.length === 0) {
        throw new LibraryManifestError(
          `Invalid library manifest: globals[${i}].name must be a non-empty string`,
        );
      }
      if (typeof g.type !== "string" || g.type.length === 0) {
        throw new LibraryManifestError(
          `Invalid library manifest: globals[${i}].type must be a non-empty string`,
        );
      }
      validateDescription(g, `globals[${i}]`);
      globals.push(g as unknown as NonNullable<LibraryManifest["globals"]>[0]);
    }
  }

  if (obj.interfaces !== undefined && !Array.isArray(obj.interfaces)) {
    throw new LibraryManifestError(
      "Invalid library manifest: 'interfaces' must be an array",
    );
  }
  const interfaces: LibraryInterfaceEntry[] = [];
  if (Array.isArray(obj.interfaces)) {
    obj.interfaces.forEach((itf: unknown, i) => {
      if (!isRecord(itf) || typeof itf.name !== "string" || itf.name === "") {
        throw new LibraryManifestError(
          `Invalid library manifest: interfaces[${i}].name must be a non-empty string`,
        );
      }
      validateMembers(itf, `interfaces[${i}]`, true);
      validateDescription(itf, `interfaces[${i}]`);
      interfaces.push(itf as unknown as LibraryInterfaceEntry);
    });
  }

  const result: LibraryManifest = {
    name,
    version,
    namespace,
    functions,
    functionBlocks,
    types,
    headers: validateHeaders(obj.headers),
    isBuiltin: Boolean(obj.isBuiltin),
  };

  if (obj.headerVersions !== undefined) {
    if (!isRecord(obj.headerVersions)) {
      throw new LibraryManifestError(
        "Invalid library manifest: headerVersions must be an object",
      );
    }
    const headerVersions: Record<string, string> = {};
    for (const [name, version] of Object.entries(obj.headerVersions)) {
      if (typeof version !== "string" || !result.headers.includes(name)) {
        throw new LibraryManifestError(
          `Invalid library manifest: headerVersions["${name}"] must be the string version of a listed header`,
        );
      }
      headerVersions[name] = version;
    }
    result.headerVersions = headerVersions;
  }

  if (Array.isArray(obj.globals)) {
    result.globals = globals;
  }
  result.interfaces = interfaces;
  if (obj.description !== undefined) {
    result.description = String(obj.description);
  }
  if (Array.isArray(obj.sourceFiles)) {
    result.sourceFiles = obj.sourceFiles as string[];
  }

  return result;
}

/** Shown when a clashing symbol has no library name stamped on it. */
const UNKNOWN_LIBRARY_LABEL = "(none)";

/**
 * Define a library symbol with `sourceNamespace` and `sourceLibrary`.
 * Same library registered again keeps the first definition.
 * A different library in another namespace is kept under `NS.NAME` and the
 * bare name is marked ambiguous. A different library in the same namespace
 * cannot be qualified apart, so registration fails instead of dropping it.
 */
function defineLibrarySymbol(
  symbolTables: SymbolTables,
  symbol: AnySymbol,
  sourceNamespace: string,
  libraryName: string,
): void {
  const stamped = { ...symbol, sourceNamespace, sourceLibrary: libraryName };
  try {
    symbolTables.globalScope.define(stamped);
  } catch (e) {
    if (!(e instanceof DuplicateSymbolError)) throw e;
    const existing = symbolTables.globalScope.lookupLocal(symbol.name);
    const existingNs = existing?.sourceNamespace ?? "";
    const existingLib = existing?.sourceLibrary ?? "";
    const sameNs = existingNs.toUpperCase() === sourceNamespace.toUpperCase();
    const sameLib = existingLib.toUpperCase() === libraryName.toUpperCase();
    if (existingNs.length === 0) {
      /* Builtin type or user symbol already owns the bare name. */
    } else if (sameNs && sameLib) {
      /* Idempotent re-register of this library. */
    } else if (!sameNs && sourceNamespace.length > 0) {
      symbolTables.markAmbiguous(
        symbol.name,
        { namespace: existingNs, libraryName: existingLib },
        { namespace: sourceNamespace, libraryName },
      );
    } else {
      const prior =
        existingLib.length > 0 ? existingLib : UNKNOWN_LIBRARY_LABEL;
      throw new DuplicateSymbolError(
        symbol.name,
        `namespace ${sourceNamespace} (libraries ${prior} and ${libraryName})`,
      );
    }
  }
  storeQualifiedLibrarySymbol(
    symbolTables,
    stamped,
    sourceNamespace,
    libraryName,
  );
}

function storeQualifiedLibrarySymbol(
  symbolTables: SymbolTables,
  stamped: AnySymbol,
  sourceNamespace: string,
  libraryName: string,
): void {
  const qualifiedName = `${sourceNamespace}.${stamped.name}`;
  const existing = symbolTables.globalScope.lookupLocal(qualifiedName);
  if (!existing) {
    /* Key is NS.NAME. symbol.name stays the bare C++ identifier so
     * codegen's `namespace::name` does not become `NS::NS.NAME`. */
    symbolTables.globalScope.define({ ...stamped }, qualifiedName);
    return;
  }
  const existingLib = existing.sourceLibrary ?? "";
  const existingNs = existing.sourceNamespace ?? "";
  const sameLib = existingLib.toUpperCase() === libraryName.toUpperCase();
  const sameNs = existingNs.toUpperCase() === sourceNamespace.toUpperCase();
  if (sameLib && sameNs) return;
  const prior = existingLib.length > 0 ? existingLib : UNKNOWN_LIBRARY_LABEL;
  throw new DuplicateSymbolError(
    stamped.name,
    `namespace ${sourceNamespace} (libraries ${prior} and ${libraryName})`,
  );
}

/**
 * The type a consumer sees for one manifest entry.
 * A struct or enum records `origin` so two libraries that reuse a name
 * stay distinct. Field types that are themselves library types stay
 * name placeholders; `resolveNamedType` turns the name back into the
 * registered struct or enum at the use site.
 */
function isOpenLibraryName(type: IECType): boolean {
  if (type.typeKind !== "elementary") return false;
  const name = (type as ElementaryType).name.toUpperCase();
  return ELEMENTARY_TYPES[name] === undefined;
}

function compositeOrigin(type: IECType): string {
  if (type.typeKind === "struct" || type.typeKind === "enum") {
    return (type as { origin?: string }).origin ?? "";
  }
  return "";
}

/**
 * `TYPE Alias : Base` takes Base's type. Elementary bases resolve immediately.
 * A composite base may itself be an alias, so callers repeat until stable.
 */
function libraryAliasBase(
  baseName: string,
  namespace: string,
  symbolTables: SymbolTables,
): IECType | undefined {
  const elementary = ELEMENTARY_TYPES[baseName.toUpperCase()];
  if (elementary) return elementary;
  const keys =
    namespace.length > 0 ? [`${namespace}.${baseName}`, baseName] : [baseName];
  for (const key of keys) {
    const sym = symbolTables.lookupType(key);
    const resolved = sym?.resolvedType;
    if (resolved === undefined || isOpenLibraryName(resolved)) continue;
    if (!key.includes(".")) {
      const origin = compositeOrigin(resolved) || (sym?.sourceNamespace ?? "");
      if (
        namespace.length > 0 &&
        origin.length > 0 &&
        origin.toUpperCase() !== namespace.toUpperCase()
      ) {
        continue;
      }
    }
    return resolved;
  }
  return undefined;
}

function assignLibraryResolvedType(
  symbolTables: SymbolTables,
  namespace: string,
  name: string,
  resolved: IECType,
): void {
  const keys = namespace.length > 0 ? [`${namespace}.${name}`, name] : [name];
  for (const key of keys) {
    const sym = symbolTables.globalScope.lookupLocal(key);
    if (sym?.kind !== "type") continue;
    if (
      namespace.length > 0 &&
      (sym.sourceNamespace ?? "").toUpperCase() !== namespace.toUpperCase()
    ) {
      continue;
    }
    sym.resolvedType = resolved;
  }
}

function bindLibraryAliases(
  manifest: LibraryManifest,
  symbolTables: SymbolTables,
): void {
  const aliases = manifest.types.filter(
    (t) =>
      t.kind === "alias" && t.baseType !== undefined && t.baseType.length > 0,
  );
  for (let pass = 0; pass < aliases.length; pass++) {
    let bound = 0;
    for (const alias of aliases) {
      const key =
        manifest.namespace.length > 0
          ? `${manifest.namespace}.${alias.name}`
          : alias.name;
      const current = symbolTables.lookupType(key)?.resolvedType;
      if (current !== undefined && !isOpenLibraryName(current)) continue;
      const base = libraryAliasBase(
        alias.baseType ?? "",
        manifest.namespace,
        symbolTables,
      );
      if (base === undefined) continue;
      assignLibraryResolvedType(
        symbolTables,
        manifest.namespace,
        alias.name,
        base,
      );
      bound++;
    }
    if (bound === 0) return;
  }
}

function libraryResolvedType(t: LibraryTypeEntry, namespace: string): IECType {
  const origin = namespace.length > 0 ? namespace : undefined;
  if (t.kind === "struct" && t.fields) {
    const structType: StructType = {
      typeKind: "struct",
      name: t.name,
      ...(origin !== undefined ? { origin } : {}),
      fields: new Map<string, IECType>(
        t.fields.map((f) => [
          f.name,
          ELEMENTARY_TYPES[f.type.toUpperCase()] ??
            ({
              typeKind: "elementary",
              name: f.type,
              sizeBits: 0,
            } as ElementaryType),
        ]),
      ),
    };
    return structType;
  }
  if (t.kind === "enum") {
    const enumType: EnumType = {
      typeKind: "enum",
      name: t.name,
      ...(origin !== undefined ? { origin } : {}),
      values: (t.members ?? []).map((member) => member.name),
    };
    return enumType;
  }
  return (
    ELEMENTARY_TYPES[t.name.toUpperCase()] ??
    ({
      typeKind: "elementary",
      name: t.name,
      sizeBits: 0,
    } as ElementaryType)
  );
}

/**
 * Register a library's symbols into the compiler's symbol tables.
 * This makes library functions, FBs, types, and interfaces available
 * for semantic analysis.
 */
export function registerLibrarySymbols(
  manifest: LibraryManifest,
  symbolTables: SymbolTables,
): void {
  // Register functions
  for (const fn of manifest.functions) {
    const returnType: ElementaryType = ELEMENTARY_TYPES[
      fn.returnType.toUpperCase()
    ] ?? {
      typeKind: "elementary",
      name: fn.returnType,
      sizeBits: 0,
    };

    defineLibrarySymbol(
      symbolTables,
      {
        name: fn.name,
        kind: "function",
        declaration: {
          kind: "FunctionDeclaration",
          sourceSpan: createDefaultSourceSpan(),
          name: fn.name,
          ...(fn.attributes !== undefined ? { attributes: fn.attributes } : {}),
          returnType: {
            kind: "TypeReference",
            sourceSpan: createDefaultSourceSpan(),
            name: fn.returnType,
            isReference: false,
            referenceKind: "none",
          },
          varBlocks: [],
          body: [],
        },
        returnType,
        parameters: fn.parameters.map((p) => {
          const sym = makeVarSymbol(
            { name: p.name, type: p.type },
            p.direction,
          );
          // Carry the optional-input marker: a parameter with an initial value
          // is optional at the call site (see Option A in the analyzer).
          if (p.initialValue !== undefined) sym.initialValue = p.initialValue;
          return sym;
        }),
        ...(fn.variadic !== undefined ? { variadic: fn.variadic } : {}),
      },
      manifest.namespace,
      manifest.name,
    );
  }

  // Register types
  for (const t of manifest.types) {
    // Structs keep their fields. Enumerations keep their members. Both carry
    // the library namespace so a consumer variable and a library function
    // result name the same type. Anything else stays an elementary placeholder.
    const resolvedType = libraryResolvedType(t, manifest.namespace);

    defineLibrarySymbol(
      symbolTables,
      {
        name: t.name,
        kind: "type",
        declaration: {
          kind: "TypeDeclaration",
          sourceSpan: createDefaultSourceSpan(),
          name: t.name,
          library: manifest.name,
          ...(t.attributes !== undefined ? { attributes: t.attributes } : {}),
          // A struct with exported fields gets a REAL StructDefinition, not the
          // self-referential alias the other kinds fall back to.
          //
          // Everything that walks a type reads `declaration.definition`: the
          // debug table recurses into a struct's fields through it, and an
          // alias that points at itself is what it treats as "opaque library
          // type, do not descend". That was fine while library structs were
          // only ever type-checked, and wrong the moment a RETAINed library
          // block held one — the struct's fields simply never reached the
          // retain blob, so the instance restored around a hole.
          definition: buildLibraryTypeDefinition(t),
        },
        resolvedType,
      },
      manifest.namespace,
      manifest.name,
    );
  }
  bindLibraryAliases(manifest, symbolTables);

  // Register function blocks. Instances expose the interface (inputs/outputs/inouts), which is also what the
  // debugger shows. `locals` serve RETAIN and blocks that EXTEND the library block.
  for (const fb of manifest.functionBlocks) {
    defineLibrarySymbol(
      symbolTables,
      {
        name: fb.name,
        kind: "functionBlock",
        declaration: makeFunctionBlockDeclaration(fb),
        inputs: fb.inputs.map((i) => makeVarSymbol(i, "input")),
        outputs: fb.outputs.map((o) => makeVarSymbol(o, "output")),
        inouts: fb.inouts.map((io) => makeVarSymbol(io, "inout")),
        // Present from archives that export them; an older archive leaves
        // this empty and a RETAINed instance of its blocks covers the visible
        // surface only, with a warning naming the block.
        locals: (fb.locals ?? []).map((l) => makeVarSymbol(l, "local")),
        libraryName: manifest.name,
        ...(fb.methods !== undefined ? { membersExported: true as const } : {}),
      },
      manifest.namespace,
      manifest.name,
    );
  }

  // Interfaces are types (a variable may name one) and contracts (an
  // IMPLEMENTS clause is checked against the methods and properties).
  for (const iface of manifest.interfaces ?? []) {
    defineLibrarySymbol(
      symbolTables,
      {
        name: iface.name,
        kind: "type",
        declaration:
          undefined as unknown as import("../frontend/ast.js").TypeDeclaration,
        resolvedType: {
          typeKind: "elementary",
          name: iface.name,
          sizeBits: 0,
        } as ElementaryType,
      },
      manifest.namespace,
      manifest.name,
    );
  }
  for (const decl of libraryInterfaceDeclarations(manifest)) {
    symbolTables.addLibraryInterface(decl);
  }

  // Register exported global variables into the shared global scope. Because
  // every imported library registers into the SAME globalScope, a program
  // importing several libraries can see all of their globals together.
  // Bare-name clashes are recorded so unqualified use is a compile error.
  for (const g of manifest.globals ?? []) {
    const varType: ElementaryType = ELEMENTARY_TYPES[g.type.toUpperCase()] ?? {
      typeKind: "elementary",
      name: g.type,
      sizeBits: 0,
    };
    defineLibrarySymbol(
      symbolTables,
      {
        name: g.name,
        kind: "variable",
        type: varType,
        declaration: {
          kind: "VarDeclaration",
          sourceSpan: createDefaultSourceSpan(),
          names: [g.name],
          ...(g.attributes !== undefined ? { attributes: g.attributes } : {}),
          type: {
            kind: "TypeReference",
            sourceSpan: createDefaultSourceSpan(),
            name: g.type,
            isReference: false,
            referenceKind: "none",
          },
        },
        isInput: false,
        isOutput: false,
        isInOut: false,
        isExternal: false,
        isGlobal: true,
        isRetain: false,
      },
      manifest.namespace,
      manifest.name,
    );
  }
}

/** A `{name, version}` pair, or a LibraryManifestError naming `where`. */
function validateRequirement(
  value: unknown,
  where: string,
): LibraryRequirement {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LibraryManifestError(
      `Invalid stlib archive: ${where} must be an object`,
    );
  }
  const v = value as Record<string, unknown>;
  if (typeof v.name !== "string" || v.name === "") {
    throw new LibraryManifestError(
      `Invalid stlib archive: ${where}.name must be a non-empty string`,
    );
  }
  if (typeof v.version !== "string") {
    throw new LibraryManifestError(
      `Invalid stlib archive: ${where}.version must be a string`,
    );
  }
  return { name: v.name, version: v.version };
}

/** A chunk's optional `headers` list must hold `{name, version?}` entries naming valid include files. */
function validateChunkHeaders(chunk: unknown, index: number): void {
  if (chunk === null || typeof chunk !== "object") return;
  const headers = (chunk as Record<string, unknown>).headers;
  if (headers === undefined) return;
  const where = `chunks[${index}].headers`;
  if (!Array.isArray(headers)) {
    throw new LibraryManifestError(
      `Invalid stlib archive: ${where} must be an array`,
    );
  }
  headers.forEach((h: unknown, i: number) => {
    if (h === null || typeof h !== "object" || Array.isArray(h)) {
      throw new LibraryManifestError(
        `Invalid stlib archive: ${where}[${i}] must be an object`,
      );
    }
    const e = h as Record<string, unknown>;
    if (typeof e.name !== "string" || !HEADER_NAME_RE.test(e.name)) {
      throw new LibraryManifestError(
        `Invalid stlib archive: ${where}[${i}].name is not a valid include filename`,
      );
    }
    if (e.version !== undefined && typeof e.version !== "string") {
      throw new LibraryManifestError(
        `Invalid stlib archive: ${where}[${i}].version must be a string`,
      );
    }
  });
}

/**
 * Load a `.stlib` archive from a parsed JSON object.
 * Validates the archive structure including formatVersion, manifest, headerCode,
 * cppCode, and dependencies.
 *
 * @throws {LibraryManifestError} if required fields are missing or invalid
 */
export function loadStlibArchive(json: unknown): StlibArchive {
  if (json === null || json === undefined || typeof json !== "object") {
    throw new LibraryManifestError(
      "Invalid stlib archive: expected a JSON object",
    );
  }

  const obj = json as Record<string, unknown>;

  // Validate formatVersion
  if (obj.formatVersion !== STLIB_INTERNAL_FORMAT_VERSION) {
    throw new LibraryManifestError(
      `Invalid stlib archive: 'formatVersion' must be ${STLIB_INTERNAL_FORMAT_VERSION}`,
    );
  }

  // Validate manifest
  if (
    obj.manifest === null ||
    obj.manifest === undefined ||
    typeof obj.manifest !== "object"
  ) {
    throw new LibraryManifestError(
      "Invalid stlib archive: 'manifest' must be an object",
    );
  }
  const manifest = loadLibraryManifest(obj.manifest);

  // Validate chunks — every per-symbol slice of the library's emitted
  // C++ output, plus its dep edges. Empty array is valid (synthetic
  // libraries like iec-std-functions ship only symbol-table entries).
  if (!Array.isArray(obj.chunks)) {
    throw new LibraryManifestError(
      "Invalid stlib archive: 'chunks' must be an array",
    );
  }

  // Validate dependencies
  if (!Array.isArray(obj.dependencies)) {
    throw new LibraryManifestError(
      "Invalid stlib archive: 'dependencies' must be an array",
    );
  }
  const dependencies = (obj.dependencies as unknown[]).map((d, i) =>
    validateRequirement(d, `dependencies[${i}]`),
  );
  (obj.chunks as unknown[]).forEach((c, i) => validateChunkHeaders(c, i));

  const archive: StlibArchive = {
    formatVersion: STLIB_INTERNAL_FORMAT_VERSION,
    manifest,
    chunks: obj.chunks as StlibArchive["chunks"],
    dependencies,
  };

  // Optional sources
  if (Array.isArray(obj.sources)) {
    archive.sources = obj.sources as Array<{
      fileName: string;
      source: string;
    }>;
  }

  // Optional globalConstants
  if (
    obj.globalConstants !== null &&
    obj.globalConstants !== undefined &&
    typeof obj.globalConstants === "object" &&
    !Array.isArray(obj.globalConstants)
  ) {
    const gc: Record<string, number> = {};
    for (const [key, val] of Object.entries(
      obj.globalConstants as Record<string, unknown>,
    )) {
      if (typeof val !== "number") {
        throw new LibraryManifestError(
          `Invalid stlib archive: globalConstants["${key}"] must be a number, got ${typeof val}`,
        );
      }
      gc[key] = val;
    }
    archive.globalConstants = gc;
  }

  return archive;
}

/**
 * Parse and validate an stlib archive from its raw JSON text.
 *
 * Browser-safe sibling of `loadStlibFromFile` — takes a string the
 * caller already obtained (HTTP fetch, IPC, FileReader, etc.) instead
 * of touching the filesystem.  Use this in environments without `fs`.
 *
 * @param raw - JSON text of the `.stlib` archive
 * @param sourceLabel - Optional label used in error messages
 * @returns The validated archive
 * @throws {LibraryManifestError} if the JSON is malformed or invalid
 */
export function loadStlibFromString(
  raw: string,
  sourceLabel: string = "<string>",
): StlibArchive {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new LibraryManifestError(
      `Invalid JSON in stlib archive: ${sourceLabel}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return loadStlibArchive(json);
}

/**
 * Parse and validate an stlib archive from raw bytes.
 *
 * Browser-safe sibling of `loadStlibFromFile` — accepts the byte
 * payload of an `.stlib` (UTF-8 encoded JSON).  Suitable for
 * `fetch(...).then(r => r.arrayBuffer())` flows and for Electron
 * preload paths that hand the renderer a `Uint8Array` over IPC.
 *
 * @param bytes - Raw UTF-8 bytes of the `.stlib` archive
 * @param sourceLabel - Optional label used in error messages
 * @returns The validated archive
 * @throws {LibraryManifestError} if the JSON is malformed or invalid
 */
export function loadStlibFromBuffer(
  bytes: Uint8Array,
  sourceLabel: string = "<buffer>",
): StlibArchive {
  // TextDecoder is available in modern Node (≥11) and every browser /
  // worker context we care about.  Avoids pulling in `Buffer` so the
  // browser bundler doesn't have to polyfill it.
  const raw = new TextDecoder("utf-8").decode(bytes);
  return loadStlibFromString(raw, sourceLabel);
}

/**
 * Register symbols from an internal JSON archive and return its chunks.
 *
 * `payload` is a JSON string or an already-parsed object. Both are the
 * formatVersion 1 archive, never a product ZIP. Bad JSON and a missing
 * required field throw LibraryManifestError. `compile()` is not involved
 * and does not grow a ZIP reader for this path.
 */
export function registerInternalStlib(
  payload: string | object,
  symbolTables: SymbolTables,
): StlibArchive {
  if (symbolTables == null) {
    throw new LibraryManifestError(
      "registerInternalStlib: symbolTables is required",
    );
  }
  const archive =
    typeof payload === "string"
      ? loadStlibFromString(payload)
      : loadStlibArchive(payload);
  registerLibrarySymbols(archive.manifest, symbolTables);
  return archive;
}

// File-shaped wrappers (`loadStlibFromFile`, `discoverStlibs`,
// `loadLibraryFromFile`, `discoverLibraries`) live in
// `src/node/library-loader.ts`.  Browser / worker consumers fetch
// bytes themselves and call the pure `loadStlibFromString` /
// `loadStlibFromBuffer` / `loadStlibArchive` / `loadLibraryManifest`
// helpers above.
