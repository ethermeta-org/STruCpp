// SPDX-License-Identifier: GPL-3.0-only
/**
 * Online-change memory layout metadata generator for STruC++.
 *
 * Emits sorted FieldMeta / ObjectMeta tables and `strucpp::online_change`
 * entrypoints into `generated_online_change.cpp` (guarded by `#ifndef __AVR__`).
 */

import type {
  CompilationUnit,
  InterfaceDeclaration,
  ProgramDeclaration,
  StructDefinition,
  TypeReference,
  VarDeclaration,
} from "../frontend/ast.js";
import type { ProjectModel } from "../project-model.js";
import { getProjectNamespace } from "../project-model.js";
import type {
  FunctionBlockSymbol,
  SymbolTables,
} from "../semantic/symbol-table.js";
import { isElementaryType } from "../semantic/type-registry.js";
import { evalIntConst, MAX_TYPE_ALIAS_DEPTH } from "../semantic/type-utils.js";
import {
  emittedCppNamespace,
  formatArrayElementAccess,
} from "./codegen-utils.js";
import { mangledMemberName, methodNamesByBlock } from "./member-mangling.js";

export interface OcTagConfig {
  readonly IEC_NAME_TO_TAG: Record<string, string>;
  readonly IEC_NAME_TO_SIZE: Record<string, number>;
  readonly DISPATCH_STRING_CAPACITY: number;
  readonly LEAF_FLAG_READONLY: number;
  readonly LEAF_FLAG_RETAIN: number;
  readonly LEAF_FLAG_PERSISTENT: number;
  readonly globalConstants?: Record<string, number>;
  readonly applyBlockFlags: (
    inherited: number,
    block: {
      isConstant: boolean;
      isRetain: boolean;
      isPersistent?: boolean | undefined;
      isNonRetain: boolean;
    },
  ) => number;
  readonly escapeCString: (s: string) => string;
}

const OC_FLAG_POINTER = 1 << 0;
const OC_FLAG_READONLY = 1 << 1;
const OC_FLAG_RETAIN = 1 << 2;
const OC_FLAG_PERSISTENT = 1 << 3;
const OC_FLAG_IN_CONFIG = 1 << 4;
const OC_FLAG_ENUM = 1 << 6;
const OC_FLAG_STRING = 1 << 7;
const OC_FLAG_WSTRING = 1 << 8;

const PTR_KIND = {
  none: 0,
  pointer_to: 1,
  ref_to: 2,
  reference_to: 3,
  interface: 4,
} as const;

const OBJ_FLAG_IN_CONFIG = 1 << 0;
const OBJ_FLAG_IS_FB = 1 << 1;
const OBJ_FLAG_IS_MOTION_FB = 1 << 2;
const OBJ_FLAG_IS_PROGRAM = 1 << 3;
const OBJ_FLAG_IS_STRUCT = 1 << 4;
const OBJ_FLAG_IS_ARRAY = 1 << 5;
const OBJ_FLAG_IS_BASE = 1 << 6;

const OC_CHAR_SIZE_BYTES = 1;
const OC_WCHAR_SIZE_BYTES = 2;

interface OcFieldEntry {
  path: string;
  typeName: string;
  cppExpr: string;
  tagName: string;
  elemSize: number;
  flags: number;
  ptrKind: number;
  inConfig: boolean;
}

interface OcObjectEntry {
  path: string;
  typeName: string;
  addrExpr: string;
  sizeExpr: string;
  flags: number;
}

function cmpPathUtf8(a: { path: string }, b: { path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function ocFieldFlagsLiteral(flags: number): string {
  const parts: string[] = [];
  if (flags & OC_FLAG_POINTER) parts.push("FIELD_POINTER");
  if (flags & OC_FLAG_READONLY) parts.push("FIELD_READONLY");
  if (flags & OC_FLAG_RETAIN) parts.push("FIELD_RETAIN");
  if (flags & OC_FLAG_PERSISTENT) parts.push("FIELD_PERSISTENT");
  if (flags & OC_FLAG_IN_CONFIG) parts.push("FIELD_IN_CONFIG");
  if (flags & OC_FLAG_ENUM) parts.push("FIELD_ENUM");
  if (flags & OC_FLAG_STRING) parts.push("FIELD_STRING");
  if (flags & OC_FLAG_WSTRING) parts.push("FIELD_WSTRING");
  return parts.length > 0 ? parts.join(" | ") : "FIELD_NONE";
}

function ocObjFlagsLiteral(flags: number): string {
  const parts: string[] = [];
  if (flags & OBJ_FLAG_IN_CONFIG) parts.push("OBJ_IN_CONFIG");
  if (flags & OBJ_FLAG_IS_FB) parts.push("OBJ_IS_FB");
  if (flags & OBJ_FLAG_IS_MOTION_FB) parts.push("OBJ_IS_MOTION_FB");
  if (flags & OBJ_FLAG_IS_PROGRAM) parts.push("OBJ_IS_PROGRAM");
  if (flags & OBJ_FLAG_IS_STRUCT) parts.push("OBJ_IS_STRUCT");
  if (flags & OBJ_FLAG_IS_ARRAY) parts.push("OBJ_IS_ARRAY");
  if (flags & OBJ_FLAG_IS_BASE) parts.push("OBJ_IS_BASE");
  return parts.length > 0 ? parts.join(" | ") : "OBJ_NONE";
}

function ptrKindName(ptrKind: number): string {
  if (ptrKind === PTR_KIND.pointer_to) return "PTR_POINTER_TO";
  if (ptrKind === PTR_KIND.ref_to) return "PTR_REF_TO";
  if (ptrKind === PTR_KIND.reference_to) return "PTR_REFERENCE_TO";
  if (ptrKind === PTR_KIND.interface) return "PTR_INTERFACE";
  return "PTR_NONE";
}

function ptrPrefix(refKind: string): string {
  if (refKind === "pointer_to") return "PTR:";
  if (refKind === "ref_to") return "REF:";
  if (refKind === "reference_to") return "REFERENCE:";
  return "PTR:";
}

function ptrCode(refKind: string): number {
  if (refKind === "pointer_to") return PTR_KIND.pointer_to;
  if (refKind === "ref_to") return PTR_KIND.ref_to;
  if (refKind === "reference_to") return PTR_KIND.reference_to;
  return PTR_KIND.none;
}

export function generateOnlineChangeSection(
  ast: CompilationUnit,
  projectModel: ProjectModel,
  symbolTables: SymbolTables,
  configGlobal: string,
  configName: string,
  cfg: OcTagConfig,
): string {
  const programByName = new Map<string, ProgramDeclaration>();
  for (const p of ast.programs) programByName.set(p.name.toUpperCase(), p);
  const ifaceDeclByUpper = new Map<string, InterfaceDeclaration>();
  for (const i of symbolTables.libraryInterfaces()) {
    ifaceDeclByUpper.set(i.name.toUpperCase(), i);
  }
  for (const i of ast.interfaces) {
    ifaceDeclByUpper.set(i.name.toUpperCase(), i);
  }
  const localUserIfaceBareUpper = new Set(
    ast.interfaces
      .filter((i) => i.library === undefined && !i.name.includes("."))
      .map((i) => i.name.toUpperCase()),
  );
  const ifaceNsByBare = new Map<string, string>();
  for (const i of [...symbolTables.libraryInterfaces(), ...ast.interfaces]) {
    const dot = i.name.indexOf(".");
    if (dot <= 0) continue;
    const ns = i.name.slice(0, dot);
    const bareU = i.name.slice(dot + 1).toUpperCase();
    const prev = ifaceNsByBare.get(bareU);
    if (prev === undefined) {
      ifaceNsByBare.set(bareU, ns);
    } else if (prev.toUpperCase() !== ns.toUpperCase()) {
      ifaceNsByBare.set(bareU, "");
    }
  }
  const interfaceNames = new Set(
    ast.interfaces.map((i) => i.name.toUpperCase()),
  );
  const ifaceBareUpper = (rawName: string): string => {
    const dot = rawName.lastIndexOf(".");
    return (dot >= 0 ? rawName.slice(dot + 1) : rawName).toUpperCase();
  };
  const projectNs = getProjectNamespace(projectModel);
  const constIntMap = new Map<string, number>();
  if (cfg.globalConstants) {
    for (const [k, v] of Object.entries(cfg.globalConstants)) {
      if (Number.isInteger(v)) constIntMap.set(k.toUpperCase(), v);
    }
  }
  const collectConstBlock = (
    varBlocks: CompilationUnit["globalVarBlocks"],
  ): void => {
    for (const block of varBlocks) {
      if (block.blockType !== "VAR_GLOBAL" || !block.isConstant) continue;
      for (const decl of block.declarations) {
        if (!decl.initialValue) continue;
        const val = evalIntConst(decl.initialValue);
        if (val === undefined) continue;
        for (const n of decl.names) constIntMap.set(n.toUpperCase(), val);
      }
    }
  };
  collectConstBlock(ast.globalVarBlocks);
  for (const config of ast.configurations) {
    collectConstBlock(config.varBlocks);
  }

  const resolveStringCap = (maxLen?: number | string): number | string => {
    if (typeof maxLen === "number") return maxLen;
    if (typeof maxLen === "string") {
      const upperLen = maxLen.toUpperCase();
      return constIntMap.get(upperLen) ?? upperLen;
    }
    return cfg.DISPATCH_STRING_CAPACITY;
  };

  const isInterfaceTypeName = (upperName: string): boolean => {
    if (
      cfg.IEC_NAME_TO_TAG[upperName] !== undefined ||
      isElementaryType(upperName)
    ) {
      return false;
    }
    if (interfaceNames.has(upperName) || ifaceDeclByUpper.has(upperName))
      return true;
    const ts = symbolTables.lookupType(upperName);
    return (
      ts !== undefined &&
      (ts.declaration == null || ts.declaration.definition == null)
    );
  };

  const isUserDefinedType = (typeName: string): boolean => {
    const upper = typeName.toUpperCase();
    if (isElementaryType(upper)) return false;
    return (
      symbolTables.lookupType(upper) !== undefined ||
      symbolTables.lookupFunctionBlock(upper) !== undefined ||
      isInterfaceTypeName(upper) ||
      programByName.has(upper)
    );
  };

  const fbMethodNames = methodNamesByBlock(
    ast,
    (upper) => symbolTables.lookupFunctionBlock(upper)?.declaration,
  );

  const fields: OcFieldEntry[] = [];
  const objects: OcObjectEntry[] = [];
  const seenFieldPaths = new Set<string>();
  const seenObjectPaths = new Set<string>();

  const toOcFieldFlags = (
    dbgFlags: number,
    inConfig: boolean,
    extra = 0,
  ): number => {
    let f = extra;
    if (dbgFlags & cfg.LEAF_FLAG_READONLY) f |= OC_FLAG_READONLY;
    if (dbgFlags & cfg.LEAF_FLAG_RETAIN) f |= OC_FLAG_RETAIN;
    if (dbgFlags & cfg.LEAF_FLAG_PERSISTENT) f |= OC_FLAG_PERSISTENT;
    if (inConfig) f |= OC_FLAG_IN_CONFIG;
    return f;
  };

  const canonicalBaseTypeSig = (
    iecName: string,
    maxLen?: number | string,
  ): string => {
    const upper = iecName.toUpperCase();
    const mapped = cfg.IEC_NAME_TO_TAG[upper];
    if (mapped === "STRING" || mapped === "WSTRING") {
      return `${mapped}:${resolveStringCap(maxLen)}`;
    }
    if (mapped !== undefined) return mapped;
    const ts = symbolTables.lookupType(upper);
    if (ts?.declaration?.definition) {
      const def = ts.declaration.definition;
      if (def.kind === "ArrayDefinition") {
        const dims = def.dimensions
          .filter((d) => !d.isVariableLength)
          .map((d) => ({
            start: evalIntConst(d.start),
            end: evalIntConst(d.end),
          }));
        if (dims.every((d) => d.start !== undefined && d.end !== undefined)) {
          const dimText = (dims as Array<{ start: number; end: number }>)
            .map((d) => `${d.start}..${d.end}`)
            .join(",");
          const elemChain =
            def.elementType.referenceChain ??
            (def.elementType.referenceKind &&
            def.elementType.referenceKind !== "none"
              ? [def.elementType.referenceKind]
              : []);
          const refChainPrefix = elemChain.map((k) => ptrPrefix(k)).join("");
          return `ARRAY[${dimText}]:${refChainPrefix}${canonicalBaseTypeSig(def.elementType.name, def.elementType.maxLength)}`;
        }
      }
      if (def.kind === "EnumDefinition") {
        const base = def.baseType?.name?.toUpperCase() ?? "INT";
        const baseTag = cfg.IEC_NAME_TO_TAG[base] ?? base;
        return `ENUM:${ts.name.toUpperCase()}:${baseTag}`;
      }
      if (def.kind === "SubrangeDefinition") {
        const base = def.baseType.name.toUpperCase();
        return cfg.IEC_NAME_TO_TAG[base] ?? base;
      }
      if (def.kind === "TypeReference") {
        if (ts.resolvedType?.typeKind === "enum") {
          const defUpper = def.name.toUpperCase();
          const base =
            defUpper !== upper && cfg.IEC_NAME_TO_TAG[defUpper] !== undefined
              ? defUpper
              : "INT";
          const baseTag = cfg.IEC_NAME_TO_TAG[base] ?? base;
          return `ENUM:${ts.name.toUpperCase()}:${baseTag}`;
        }
        if (def.referenceKind && def.referenceKind !== "none") {
          return `${ptrPrefix(def.referenceKind)}${canonicalBaseTypeSig(def.name, def.maxLength)}`;
        }
        return def.name.toUpperCase() === upper
          ? upper
          : canonicalBaseTypeSig(def.name, def.maxLength);
      }
    }
    return upper;
  };

  const resolveReferenceChain = (
    typeRef: TypeReference,
  ): { kind: string; sig: string } | undefined => {
    const chain = typeRef.referenceChain;
    if (typeRef.referenceKind && typeRef.referenceKind !== "none") {
      const targetChain =
        chain && chain.length > 1
          ? chain
              .slice(1)
              .map((k) => ptrPrefix(k))
              .join("")
          : "";
      let targetSig: string;
      if (typeRef.arrayDimensions && typeRef.elementTypeName) {
        const dims = typeRef.arrayDimensions
          .map((d) => `${d.start}..${d.end}`)
          .join(",");
        const elemChainPrefix = (typeRef.elementReferenceChain ?? [])
          .map((k) => ptrPrefix(k))
          .join("");
        targetSig = `ARRAY[${dims}]:${elemChainPrefix}${canonicalBaseTypeSig(typeRef.elementTypeName, typeRef.elementMaxLength)}`;
      } else {
        targetSig = canonicalBaseTypeSig(typeRef.name, typeRef.maxLength);
      }
      return {
        kind: typeRef.referenceKind,
        sig: `${ptrPrefix(typeRef.referenceKind)}${targetChain}${targetSig}`,
      };
    }

    // Follow TypeReference aliases to see if this type resolves to a pointer/reference.
    let name = typeRef.name.toUpperCase();
    for (let depth = 0; depth < MAX_TYPE_ALIAS_DEPTH; depth++) {
      const def = symbolTables.lookupType(name)?.declaration?.definition;
      if (def?.kind !== "TypeReference") return undefined;
      if (def.referenceKind && def.referenceKind !== "none") {
        return resolveReferenceChain(def);
      }
      if (def.name.toUpperCase() === name) return undefined;
      name = def.name.toUpperCase();
    }
    return undefined;
  };

  const isMotionFunctionBlock = (fbSym: FunctionBlockSymbol): boolean => {
    const visited = new Set<string>();
    let cur: FunctionBlockSymbol | undefined = fbSym;
    while (cur && !visited.has(cur.name.toUpperCase())) {
      const upper = cur.name.toUpperCase();
      visited.add(upper);
      const lib = cur.libraryName?.toLowerCase();
      if (
        lib === "mc" ||
        lib === "smc" ||
        upper.startsWith("MC_") ||
        upper.startsWith("SMC_")
      ) {
        return true;
      }
      const baseName: string | undefined = cur.declaration.extends;
      cur = baseName
        ? symbolTables.lookupFunctionBlock(baseName.toUpperCase())
        : undefined;
    }
    return false;
  };

  const addField = (
    path: string,
    cppExpr: string,
    typeName: string,
    tagName: string,
    elemSize: number,
    flags: number,
    ptrKind: number,
    inConfig: boolean,
  ): void => {
    if (seenFieldPaths.has(path)) return;
    seenFieldPaths.add(path);
    fields.push({
      path,
      typeName,
      cppExpr,
      tagName,
      elemSize,
      flags,
      ptrKind,
      inConfig,
    });
  };

  const addObject = (
    path: string,
    cppExpr: string,
    typeName: string,
    flags: number,
  ): void => {
    if (seenObjectPaths.has(path)) return;
    seenObjectPaths.add(path);
    objects.push({
      path,
      typeName,
      addrExpr: `(void*)&${cppExpr}`,
      sizeExpr: `sizeof(${cppExpr})`,
      flags,
    });
  };

  const addBaseObject = (
    path: string,
    addrExpr: string,
    sizeExpr: string,
    typeName: string,
    flags: number,
  ): void => {
    if (seenObjectPaths.has(path)) return;
    seenObjectPaths.add(path);
    objects.push({ path, typeName, addrExpr, sizeExpr, flags });
  };

  const fbBaseCppType = (fbSym: FunctionBlockSymbol): string => {
    if (fbSym.libraryName === "iec-standard-fb") {
      return `::${projectNs}::${fbSym.declaration.name}`;
    }
    const subNs = emittedCppNamespace(fbSym.sourceNamespace);
    return subNs
      ? `::${projectNs}::${subNs}::${fbSym.declaration.name}`
      : `::${projectNs}::${fbSym.declaration.name}`;
  };

  const memberCppName = (
    varName: string,
    typeRef: TypeReference | undefined,
    ownerTypeName?: string,
  ): string =>
    mangledMemberName(varName, typeRef?.name, {
      isUserDefinedType,
      methodNames:
        ownerTypeName !== undefined
          ? fbMethodNames.get(ownerTypeName.toUpperCase())
          : undefined,
    });

  const libraryMemberCppName = (
    v: {
      name: string;
      declaration: VarDeclaration;
      cppName?: string | undefined;
    },
    ownerTypeName: string,
  ): string =>
    v.cppName ?? memberCppName(v.name, v.declaration.type, ownerTypeName);

  const visitTypeRef = (
    path: string,
    cppExpr: string,
    typeRef: TypeReference,
    flags: number,
    inConfig: boolean,
  ): void => {
    const refInfo = resolveReferenceChain(typeRef);
    if (refInfo !== undefined) {
      addField(
        path,
        cppExpr,
        refInfo.sig,
        "NONE",
        0,
        toOcFieldFlags(flags, inConfig, OC_FLAG_POINTER),
        ptrCode(refInfo.kind),
        inConfig,
      );
      return;
    }

    if (typeRef.arrayDimensions && typeRef.elementTypeName) {
      const dims = typeRef.arrayDimensions;
      const isIfaceElem = isInterfaceTypeName(
        typeRef.elementTypeName.toUpperCase(),
      );
      const elemSig = isIfaceElem
        ? `ITF:${ifaceBareUpper(typeRef.elementTypeName)}`
        : canonicalBaseTypeSig(
            typeRef.elementTypeName,
            typeRef.elementMaxLength,
          );
      const refChainPrefix = (typeRef.elementReferenceChain ?? [])
        .map((k) => ptrPrefix(k))
        .join("");
      const dimText = dims.map((d) => `${d.start}..${d.end}`).join(",");
      addObject(
        path,
        cppExpr,
        `ARRAY[${dimText}]:${refChainPrefix}${elemSig}`,
        OBJ_FLAG_IS_ARRAY | (inConfig ? OBJ_FLAG_IN_CONFIG : 0),
      );
      const elemChain = typeRef.elementReferenceChain ?? [];
      const firstRef = elemChain[0];
      const elemTypeRef: TypeReference = {
        kind: "TypeReference",
        sourceSpan: typeRef.sourceSpan,
        name: typeRef.elementTypeName,
        isReference: elemChain.length > 0,
        referenceKind: firstRef ?? "none",
        ...(elemChain.length > 0 ? { referenceChain: elemChain } : {}),
        ...(typeRef.elementMaxLength !== undefined
          ? { maxLength: typeRef.elementMaxLength }
          : {}),
      };
      walkArrayDims(path, cppExpr, dims, 0, elemTypeRef, flags, inConfig, []);
      return;
    }

    const name = typeRef.name.toUpperCase();
    if (isInterfaceTypeName(name)) {
      addField(
        path,
        cppExpr,
        `ITF:${ifaceBareUpper(name)}`,
        "NONE",
        0,
        toOcFieldFlags(flags, inConfig, OC_FLAG_POINTER),
        PTR_KIND.interface,
        inConfig,
      );
      return;
    }

    if (name === "CHAR" || name === "WCHAR") {
      addField(
        path,
        cppExpr,
        name,
        "NONE",
        name === "WCHAR" ? OC_WCHAR_SIZE_BYTES : OC_CHAR_SIZE_BYTES,
        toOcFieldFlags(flags, inConfig),
        PTR_KIND.none,
        inConfig,
      );
      return;
    }

    const tagName = cfg.IEC_NAME_TO_TAG[name];
    if (tagName !== undefined) {
      let extra = 0;
      let typeSig: string = tagName;
      if (tagName === "STRING") {
        extra |= OC_FLAG_STRING;
        typeSig = `STRING:${resolveStringCap(typeRef.maxLength)}`;
      } else if (tagName === "WSTRING") {
        extra |= OC_FLAG_WSTRING;
        typeSig = `WSTRING:${resolveStringCap(typeRef.maxLength)}`;
      }
      const size = cfg.IEC_NAME_TO_SIZE[name] ?? 0;
      addField(
        path,
        cppExpr,
        typeSig,
        tagName,
        size,
        toOcFieldFlags(flags, inConfig, extra),
        PTR_KIND.none,
        inConfig,
      );
      return;
    }

    const ts = symbolTables.lookupType(name);
    if (ts) {
      if (ts.declaration == null || ts.declaration.definition == null) {
        return;
      }
      const def = ts.declaration.definition;
      if (def.kind === "StructDefinition") {
        addObject(
          path,
          cppExpr,
          `STRUCT:${ts.name.toUpperCase()}`,
          OBJ_FLAG_IS_STRUCT | (inConfig ? OBJ_FLAG_IN_CONFIG : 0),
        );
        visitStructFields(path, cppExpr, def, flags, inConfig);
        return;
      }
      if (def.kind === "ArrayDefinition") {
        const dims = def.dimensions
          .filter((d) => !d.isVariableLength)
          .map((d) => ({
            start: evalIntConst(d.start),
            end: evalIntConst(d.end),
          }));
        if (dims.some((d) => d.start === undefined || d.end === undefined)) {
          return;
        }
        const constDims = dims as Array<{ start: number; end: number }>;
        const isIfaceElem = isInterfaceTypeName(
          def.elementType.name.toUpperCase(),
        );
        const elemChain =
          def.elementType.referenceChain ??
          (def.elementType.referenceKind &&
          def.elementType.referenceKind !== "none"
            ? [def.elementType.referenceKind]
            : []);
        const refChainPrefix = elemChain.map((k) => ptrPrefix(k)).join("");
        const elemSig = isIfaceElem
          ? `ITF:${def.elementType.name.toUpperCase()}`
          : canonicalBaseTypeSig(
              def.elementType.name,
              def.elementType.maxLength,
            );
        const dimText = constDims.map((d) => `${d.start}..${d.end}`).join(",");
        addObject(
          path,
          cppExpr,
          `ARRAY[${dimText}]:${refChainPrefix}${elemSig}`,
          OBJ_FLAG_IS_ARRAY | (inConfig ? OBJ_FLAG_IN_CONFIG : 0),
        );
        walkArrayDims(
          path,
          cppExpr,
          constDims,
          0,
          def.elementType,
          flags,
          inConfig,
          [],
        );
        return;
      }
      if (def.kind === "EnumDefinition") {
        const baseName = def.baseType?.name?.toUpperCase() ?? "INT";
        const baseTag = cfg.IEC_NAME_TO_TAG[baseName];
        if (baseTag === undefined) return;
        const size =
          cfg.IEC_NAME_TO_SIZE[baseName] ?? cfg.IEC_NAME_TO_SIZE["INT"] ?? 0;
        addField(
          path,
          cppExpr,
          `ENUM:${ts.name.toUpperCase()}:${baseTag}`,
          baseTag,
          size,
          toOcFieldFlags(flags, inConfig, OC_FLAG_ENUM),
          PTR_KIND.none,
          inConfig,
        );
        return;
      }
      if (def.kind === "SubrangeDefinition") {
        const baseName = def.baseType.name.toUpperCase();
        const baseTag = cfg.IEC_NAME_TO_TAG[baseName];
        if (baseTag === undefined) return;
        addField(
          path,
          cppExpr,
          baseTag,
          baseTag,
          cfg.IEC_NAME_TO_SIZE[baseName] ?? 0,
          toOcFieldFlags(flags, inConfig),
          PTR_KIND.none,
          inConfig,
        );
        return;
      }
      if (def.kind === "TypeReference") {
        if (ts.resolvedType?.typeKind === "enum") {
          const defUpper = def.name.toUpperCase();
          const baseName =
            defUpper !== name && cfg.IEC_NAME_TO_TAG[defUpper] !== undefined
              ? defUpper
              : "INT";
          const baseTag = cfg.IEC_NAME_TO_TAG[baseName] ?? "INT";
          const size =
            cfg.IEC_NAME_TO_SIZE[baseName] ?? cfg.IEC_NAME_TO_SIZE["INT"] ?? 0;
          addField(
            path,
            cppExpr,
            `ENUM:${ts.name.toUpperCase()}:${baseTag}`,
            baseTag,
            size,
            toOcFieldFlags(flags, inConfig, OC_FLAG_ENUM),
            PTR_KIND.none,
            inConfig,
          );
          return;
        }
        if (def.name.toUpperCase() === name) return;
        visitTypeRef(path, cppExpr, def, flags, inConfig);
        return;
      }
      return;
    }

    const fbSym = symbolTables.lookupFunctionBlock(name);
    if (fbSym) {
      const objFlags =
        OBJ_FLAG_IS_FB |
        (inConfig ? OBJ_FLAG_IN_CONFIG : 0) |
        (isMotionFunctionBlock(fbSym) ? OBJ_FLAG_IS_MOTION_FB : 0);
      addObject(path, cppExpr, `FB:${fbSym.name.toUpperCase()}`, objFlags);
      const resolveFbInNs = (
        fbRef: string,
        ownerNs?: string,
      ): FunctionBlockSymbol | undefined => {
        if (!fbRef.includes(".") && ownerNs) {
          const qualified = symbolTables.lookupFunctionBlock(
            `${ownerNs}.${fbRef}`,
          );
          if (qualified) return qualified;
        }
        return symbolTables.lookupFunctionBlock(fbRef);
      };
      const seenIfaceBases = new Set<string>();
      const collectImplementedIface = (
        rawName: string,
        ownerNs?: string,
      ): void => {
        const candidates =
          !rawName.includes(".") && ownerNs
            ? [`${ownerNs}.${rawName}`, rawName]
            : [rawName];
        for (const cand of candidates) {
          const candUpper = cand.toUpperCase();
          const ts = symbolTables.lookupType(candUpper);
          const decl = ifaceDeclByUpper.get(candUpper);
          if (!ts && !decl) continue;
          const rawSymName = ts?.name ?? decl!.name;
          const dotInSym = rawSymName.lastIndexOf(".");
          const bareName =
            dotInSym >= 0 ? rawSymName.slice(dotInSym + 1) : rawSymName;
          const upperBare = bareName.toUpperCase();
          const candDot = cand.indexOf(".");
          const nsFromBare =
            decl?.library !== undefined ||
            !localUserIfaceBareUpper.has(upperBare)
              ? ifaceNsByBare.get(upperBare)
              : undefined;
          const nsSource =
            ts?.sourceNamespace ||
            (candDot > 0 ? cand.slice(0, candDot) : undefined) ||
            (dotInSym > 0 ? rawSymName.slice(0, dotInSym) : undefined) ||
            (nsFromBare && nsFromBare.length > 0 ? nsFromBare : undefined);
          const subNs = emittedCppNamespace(nsSource);
          const cppType = subNs
            ? `::${projectNs}::${subNs}::${bareName}`
            : `::${projectNs}::${bareName}`;
          if (!seenIfaceBases.has(upperBare)) {
            seenIfaceBases.add(upperBare);
            addBaseObject(
              `${path}::ITF:${upperBare}`,
              `(void*)static_cast<const ${cppType}*>(&${cppExpr})`,
              `sizeof(${cppType})`,
              `ITF:${upperBare}`,
              OBJ_FLAG_IS_BASE | (inConfig ? OBJ_FLAG_IN_CONFIG : 0),
            );
          }
          const nextNs = nsSource ?? ownerNs;
          for (const parentIface of decl?.extends ?? []) {
            collectImplementedIface(parentIface, nextNs);
          }
          return;
        }
      };
      const emitFbImplements = (cur: FunctionBlockSymbol): void => {
        for (const ifaceName of cur.declaration.implements ?? []) {
          collectImplementedIface(ifaceName, cur.sourceNamespace);
        }
      };

      emitFbImplements(fbSym);
      const seenBases = new Set<string>([fbSym.name.toUpperCase()]);
      let baseName: string | undefined = fbSym.declaration.extends;
      let baseOwnerNs: string | undefined = fbSym.sourceNamespace;
      while (baseName) {
        const baseSym = resolveFbInNs(baseName, baseOwnerNs);
        if (!baseSym || seenBases.has(baseSym.name.toUpperCase())) break;
        seenBases.add(baseSym.name.toUpperCase());
        const baseCppType = fbBaseCppType(baseSym);
        addBaseObject(
          `${path}::${baseSym.name.toUpperCase()}`,
          `(void*)static_cast<const ${baseCppType}*>(&${cppExpr})`,
          `sizeof(${baseCppType})`,
          `FB:${baseSym.name.toUpperCase()}`,
          OBJ_FLAG_IS_FB |
            OBJ_FLAG_IS_BASE |
            (inConfig ? OBJ_FLAG_IN_CONFIG : 0),
        );
        emitFbImplements(baseSym);
        baseOwnerNs = baseSym.sourceNamespace ?? baseOwnerNs;
        baseName = baseSym.declaration.extends;
      }
      visitFunctionBlockMembers(
        name,
        path,
        cppExpr,
        flags,
        inConfig,
        new Set(),
      );
    }
  };

  const walkArrayDims = (
    path: string,
    cppExpr: string,
    dims: Array<{ start: number; end: number }>,
    dimIdx: number,
    elementType: TypeReference,
    flags: number,
    inConfig: boolean,
    indices: number[],
  ): void => {
    if (dimIdx >= dims.length) {
      visitTypeRef(
        path,
        formatArrayElementAccess(cppExpr, indices),
        elementType,
        flags,
        inConfig,
      );
      return;
    }
    const { start, end } = dims[dimIdx]!;
    for (let i = start; i <= end; i++) {
      walkArrayDims(
        `${path}[${i}]`,
        cppExpr,
        dims,
        dimIdx + 1,
        elementType,
        flags,
        inConfig,
        [...indices, i],
      );
    }
  };

  const visitStructFields = (
    path: string,
    cppExpr: string,
    def: StructDefinition,
    flags: number,
    inConfig: boolean,
  ): void => {
    for (const fieldDecl of def.fields) {
      for (const fieldName of fieldDecl.names) {
        visitTypeRef(
          `${path}.${fieldName.toUpperCase()}`,
          `${cppExpr}.${memberCppName(fieldName, fieldDecl.type)}`,
          fieldDecl.type,
          flags,
          inConfig,
        );
      }
    }
  };

  const visitFunctionBlockMembers = (
    fbName: string,
    path: string,
    cppExpr: string,
    flags: number,
    inConfig: boolean,
    seen: Set<string>,
  ): void => {
    const fbSym = symbolTables.lookupFunctionBlock(fbName);
    if (!fbSym || seen.has(fbName)) return;
    seen.add(fbName);
    if (fbSym.declaration.extends !== undefined) {
      visitFunctionBlockMembers(
        fbSym.declaration.extends.toUpperCase(),
        path,
        cppExpr,
        flags,
        inConfig,
        seen,
      );
    }

    if (fbSym.libraryName !== undefined) {
      const roLocals = new Set<string>();
      for (const b of fbSym.declaration.varBlocks) {
        if (!b.isConstant) continue;
        for (const d of b.declarations) {
          for (const n of d.names) roLocals.add(n.toUpperCase());
        }
      }
      const libVars = [
        ...fbSym.inputs,
        ...fbSym.outputs,
        ...fbSym.inouts,
        ...fbSym.locals,
      ];
      for (const v of libVars) {
        let localFlags = flags;
        if (v.isNonRetain) {
          localFlags &= ~(cfg.LEAF_FLAG_RETAIN | cfg.LEAF_FLAG_PERSISTENT);
        } else if (v.isPersistent) {
          localFlags |= cfg.LEAF_FLAG_PERSISTENT | cfg.LEAF_FLAG_RETAIN;
        } else if (v.isRetain) {
          localFlags |= cfg.LEAF_FLAG_RETAIN;
        }
        if (roLocals.has(v.name.toUpperCase())) {
          localFlags |= cfg.LEAF_FLAG_READONLY;
        }
        visitTypeRef(
          `${path}.${v.name.toUpperCase()}`,
          `${cppExpr}.${libraryMemberCppName(v, fbName)}`,
          v.declaration.type,
          localFlags,
          inConfig,
        );
      }
      return;
    }

    for (const block of fbSym.declaration.varBlocks) {
      if (
        block.blockType !== "VAR" &&
        block.blockType !== "VAR_INPUT" &&
        block.blockType !== "VAR_OUTPUT" &&
        block.blockType !== "VAR_IN_OUT"
      ) {
        continue;
      }
      const memberFlags = cfg.applyBlockFlags(flags, block);
      for (const decl of block.declarations) {
        for (const fieldName of decl.names) {
          visitTypeRef(
            `${path}.${fieldName.toUpperCase()}`,
            `${cppExpr}.${memberCppName(fieldName, decl.type, fbName)}`,
            decl.type,
            memberFlags,
            inConfig,
          );
        }
      }
    }

    for (const method of fbSym.declaration.methods) {
      for (const block of method.varBlocks) {
        if (block.blockType !== "VAR_INST") continue;
        const memberFlags = cfg.applyBlockFlags(flags, block);
        for (const decl of block.declarations) {
          for (const fieldName of decl.names) {
            const cppMember = `__${method.name}__${fieldName}`;
            visitTypeRef(
              `${path}.${cppMember.toUpperCase()}`,
              `${cppExpr}.${cppMember}`,
              decl.type,
              memberFlags,
              inConfig,
            );
          }
        }
      }
    }
  };

  const seenGlobals = new Set<string>();
  for (const block of ast.globalVarBlocks) {
    if (block.blockType !== "VAR_GLOBAL") continue;
    const declFlags = cfg.applyBlockFlags(0, block);
    for (const decl of block.declarations) {
      for (const varName of decl.names) {
        const key = varName.toUpperCase();
        if (seenGlobals.has(key)) continue;
        seenGlobals.add(key);
        const cppExpr = block.isConstant
          ? `::${projectNs}::${varName}`
          : `::${projectNs}::${varName}.value`;
        visitTypeRef(
          key,
          cppExpr,
          decl.type,
          declFlags,
          false,
        );
      }
    }
  }
  for (const config of ast.configurations) {
    for (const block of config.varBlocks) {
      if (block.blockType !== "VAR_GLOBAL") continue;
      const declFlags = cfg.applyBlockFlags(0, block);
      for (const decl of block.declarations) {
        for (const varName of decl.names) {
          const key = varName.toUpperCase();
          if (seenGlobals.has(key)) continue;
          seenGlobals.add(key);
          visitTypeRef(
            key,
            `::${projectNs}::${varName}.value`,
            decl.type,
            declFlags,
            false,
          );
        }
      }
    }
  }

  for (const config of projectModel.configurations) {
    for (const resource of config.resources) {
      for (const task of resource.tasks) {
        for (const instance of task.programInstances) {
          const prog = programByName.get(instance.programType.toUpperCase());
          if (!prog) continue;
          const instName = instance.instanceName.toUpperCase();
          const baseCpp = `${configGlobal}.${instance.instanceName}`;
          addObject(
            instName,
            baseCpp,
            `PROGRAM:${prog.name.toUpperCase()}`,
            OBJ_FLAG_IN_CONFIG | OBJ_FLAG_IS_PROGRAM,
          );
          for (const block of prog.varBlocks) {
            if (
              block.blockType !== "VAR" &&
              block.blockType !== "VAR_INPUT" &&
              block.blockType !== "VAR_OUTPUT"
            ) {
              continue;
            }
            const declFlags = cfg.applyBlockFlags(0, block);
            for (const decl of block.declarations) {
              for (const varName of decl.names) {
                visitTypeRef(
                  `${instName}.${varName.toUpperCase()}`,
                  `${baseCpp}.${memberCppName(varName, decl.type)}`,
                  decl.type,
                  declFlags,
                  true,
                );
              }
            }
          }
        }
      }
    }
  }

  fields.sort(cmpPathUtf8);
  objects.sort(cmpPathUtf8);

  const lines: string[] = [];
  lines.push("#ifndef __AVR__");
  lines.push(
    "// Generated by STruC++ online-change-gen - Do not edit by hand.",
  );
  lines.push('#include "generated.hpp"');
  lines.push('#include "debug_table.hpp"');
  lines.push('#include "online_change.hpp"');
  lines.push("");
  lines.push(
    `extern ::${projectNs}::Configuration_${configName} ${configGlobal};`,
  );
  lines.push("");
  lines.push("namespace strucpp { namespace online_change {");
  lines.push("");

  lines.push(`static const FieldMeta kOcFields[${fields.length || 1}] = {`);
  if (fields.length === 0) {
    lines.push(
      '    { "", "", nullptr, 0u, 0u, 0u, 0u, PTR_NONE, FIELD_NONE, nullptr, nullptr, nullptr },',
    );
  } else {
    for (const f of fields) {
      const tagExpr =
        f.tagName === "NONE"
          ? "TAG_NONE"
          : `::strucpp::debug::TAG_${f.tagName}`;
      const isRo = (f.flags & OC_FLAG_READONLY) !== 0;
      const isPtr = f.ptrKind !== PTR_KIND.none;
      const elemSizeExpr = isPtr
        ? "static_cast<uint16_t>(sizeof(void*))"
        : `${f.elemSize}u`;
      const copyExpr =
        isPtr || isRo ? "nullptr" : `field_copy_fn<decltype(${f.cppExpr})>()`;
      const readPtrExpr = isPtr
        ? `ptr_read_fn<decltype(${f.cppExpr})>()`
        : "nullptr";
      const writePtrExpr =
        isPtr && !isRo ? `ptr_write_fn<decltype(${f.cppExpr})>()` : "nullptr";
      lines.push(
        `    { "${cfg.escapeCString(f.path)}", "${cfg.escapeCString(f.typeName)}", ` +
          `(void*)&${f.cppExpr}, 0u, sizeof(${f.cppExpr}), ${elemSizeExpr}, ` +
          `${tagExpr}, ${ptrKindName(f.ptrKind)}, ${ocFieldFlagsLiteral(f.flags)}, ` +
          `${copyExpr}, ${readPtrExpr}, ${writePtrExpr} },`,
      );
    }
  }
  lines.push("};");
  lines.push("");

  lines.push(`static const ObjectMeta kOcObjects[${objects.length || 1}] = {`);
  if (objects.length === 0) {
    lines.push('    { "", "", nullptr, 0u, 0u, OBJ_NONE },');
  } else {
    for (const o of objects) {
      lines.push(
        `    { "${cfg.escapeCString(o.path)}", "${cfg.escapeCString(o.typeName)}", ` +
          `${o.addrExpr}, 0u, ${o.sizeExpr}, ${ocObjFlagsLiteral(o.flags)} },`,
      );
    }
  }
  lines.push("};");
  lines.push("");

  lines.push("extern const LayoutMeta kLayoutMeta = {");
  lines.push("    LAYOUT_VERSION,");
  lines.push("    0u,");
  lines.push(`    sizeof(::${projectNs}::Configuration_${configName}),`);
  lines.push(`    (const void*)&::${configGlobal},`);
  lines.push(`    ${fields.length > 0 ? "kOcFields" : "nullptr"},`);
  lines.push(`    ${fields.length}u,`);
  lines.push(`    ${objects.length}u,`);
  lines.push(`    ${objects.length > 0 ? "kOcObjects" : "nullptr"}`);
  lines.push("};");
  lines.push("");
  lines.push(
    "int32_t migrate_from(const LayoutMeta* old_meta, MigrateReport* report, bool dry_run) noexcept {",
  );
  lines.push(
    "    return migrate_layout(old_meta, &kLayoutMeta, report, dry_run);",
  );
  lines.push("}");
  lines.push("");
  lines.push("} } // namespace strucpp::online_change");
  lines.push("#endif  // __AVR__");
  return lines.join("\n") + "\n";
}
