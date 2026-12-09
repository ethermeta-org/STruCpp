// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Runtime - Online Change Layout Metadata & Migration
 *
 * Pure C++14-clean header consumed by generated_online_change.cpp and
 * runtime_v4_entry.cpp. Contains zero host runtime dependencies so PLC
 * artifacts retain zero new dynamic imports.
 */

#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <type_traits>

#include "debug_table.hpp"
#include "iec_char.hpp"
#include "iec_enum.hpp"
#include "iec_interface.hpp"
#include "iec_pointer.hpp"
#include "iec_ptr.hpp"
#include "iec_string.hpp"
#include "iec_var.hpp"
#include "iec_wstring.hpp"

#ifndef __AVR__

namespace strucpp {
namespace online_change {

constexpr uint32_t LAYOUT_VERSION = 1u;
constexpr size_t ISSUE_TEXT_MAX = 128u;
constexpr size_t PATH_LOOKUP_BUF_MAX = 256u;
constexpr int32_t AXIS_ID_NONE = -1;
constexpr uint8_t TAG_NONE = 0xFFu;

enum FieldFlags : uint32_t {
    FIELD_NONE       = 0u,
    FIELD_POINTER    = 1u << 0,
    FIELD_READONLY   = 1u << 1,
    FIELD_RETAIN     = 1u << 2,
    FIELD_PERSISTENT = 1u << 3,
    FIELD_IN_CONFIG  = 1u << 4,
    FIELD_LOCATED    = 1u << 5,
    FIELD_ENUM       = 1u << 6,
    FIELD_STRING     = 1u << 7,
    FIELD_WSTRING    = 1u << 8
};

enum PointerKind : uint8_t {
    PTR_NONE         = 0u,
    PTR_POINTER_TO   = 1u,
    PTR_REF_TO       = 2u,
    PTR_REFERENCE_TO = 3u,
    PTR_INTERFACE    = 4u
};

enum ObjectFlags : uint32_t {
    OBJ_NONE         = 0u,
    OBJ_IN_CONFIG    = 1u << 0,
    OBJ_IS_FB        = 1u << 1,
    OBJ_IS_MOTION_FB = 1u << 2,
    OBJ_IS_PROGRAM   = 1u << 3,
    OBJ_IS_STRUCT    = 1u << 4,
    OBJ_IS_ARRAY     = 1u << 5,
    OBJ_IS_BASE      = 1u << 6
};

enum MigrateIssueKind : uint32_t {
    ISSUE_NONE             = 0u,
    ISSUE_ADDED            = 1u,
    ISSUE_REMOVED          = 2u,
    ISSUE_TYPE_CHANGED     = 3u,
    ISSUE_BAD_POINTER      = 4u,
    ISSUE_ACTIVE_MOTION_FB = 5u
};

using CopyValueFn = void (*)(const void* old_p, void* new_p);
using ReadPtrFn   = const void* (*)(const void* old_p);
using WritePtrFn  = void (*)(void* new_p, void* val);

struct FieldMeta {
    const char* path;
    const char* type_name;
    void*       addr;
    size_t      offset;
    size_t      size;
    uint16_t    elem_size;
    uint8_t     type_tag;
    uint8_t     ptr_kind;
    uint32_t    flags;
    CopyValueFn copy_fn;
    ReadPtrFn   read_ptr;
    WritePtrFn  write_ptr;
};

struct ObjectMeta {
    const char* path;
    const char* type_name;
    void*       addr;
    size_t      offset;
    size_t      size;
    uint32_t    flags;
};

struct LayoutMeta {
    uint32_t          version;
    uint32_t          reserved;
    size_t            instance_size;
    const void*       config_base;
    const FieldMeta*  fields;
    uint32_t          field_count;
    uint32_t          object_count;
    const ObjectMeta* objects;
};

struct MigrateIssue {
    uint32_t kind;
    int32_t  axis_id;
    char     path[ISSUE_TEXT_MAX];
    char     detail[ISSUE_TEXT_MAX];
};

struct MigrateReport {
    uint32_t      matched_fields;
    uint32_t      added_fields;
    uint32_t      removed_fields;
    uint32_t      type_changed_fields;
    uint32_t      relocated_pointers;
    uint32_t      bad_pointers;
    uint32_t      active_motion_conflicts;
    uint32_t      issue_count;
    uint32_t      total_issues;
    MigrateIssue* issues;
    uint32_t      issue_cap;
};

#if INTPTR_MAX == INT64_MAX
static_assert(sizeof(FieldMeta) == 72u, "FieldMeta ABI size");
static_assert(sizeof(ObjectMeta) == 48u, "ObjectMeta ABI size");
static_assert(offsetof(LayoutMeta, instance_size) == 8u, "LayoutMeta instance_size offset");
static_assert(sizeof(LayoutMeta) == 48u, "LayoutMeta ABI size");
static_assert(sizeof(MigrateIssue) == 264u, "MigrateIssue ABI size");
static_assert(offsetof(MigrateReport, issues) == 40u, "MigrateReport issues offset");
static_assert(sizeof(MigrateReport) == 56u, "MigrateReport ABI size");
#endif

// ---------------------------------------------------------------------------
// Type-safe copy & pointer traits parameterized by decltype(member)
// ---------------------------------------------------------------------------

template <typename VarT>
struct FieldOps {
    static void copy(const void* old_p, void* new_p) noexcept {
        if (!old_p || !new_p) return;
        std::memcpy(new_p, old_p, sizeof(VarT));
    }
};

template <typename T>
struct FieldOps<IECVar<T>> {
    static void copy(const void* old_p, void* new_p) noexcept {
        const auto* src = static_cast<const IECVar<T>*>(old_p);
        auto* dst = static_cast<IECVar<T>*>(new_p);
        dst->unforce();
        dst->set(src->get_underlying());
        if (src->is_forced()) {
            dst->force(src->get_forced_value());
        }
    }
};

template <typename EnumT>
struct FieldOps<IEC_ENUM_Var<EnumT>> {
    static void copy(const void* old_p, void* new_p) noexcept {
        const auto* src = static_cast<const IEC_ENUM_Var<EnumT>*>(old_p);
        auto* dst = static_cast<IEC_ENUM_Var<EnumT>*>(new_p);
        dst->unforce();
        dst->set(src->get_underlying());
        if (src->is_forced()) {
            dst->force(src->get_forced_value());
        }
    }
};

template <typename CharT>
struct FieldOps<IECCharVar<CharT>> {
    static void copy(const void* old_p, void* new_p) noexcept {
        const auto* src = static_cast<const IECCharVar<CharT>*>(old_p);
        auto* dst = static_cast<IECCharVar<CharT>*>(new_p);
        dst->unforce();
        dst->set(src->get_underlying());
        if (src->is_forced()) {
            dst->force(src->get_forced_value());
        }
    }
};

template <size_t MaxLen>
struct FieldOps<IECStringVar<MaxLen>> {
    static void copy(const void* old_p, void* new_p) noexcept {
        const auto* src = static_cast<const IECStringVar<MaxLen>*>(old_p);
        auto* dst = static_cast<IECStringVar<MaxLen>*>(new_p);
        dst->unforce();
        dst->set(src->get_underlying());
        if (src->is_forced()) {
            dst->force(src->get_forced_value());
        }
    }
};

template <size_t MaxLen>
struct FieldOps<IECWStringVar<MaxLen>> {
    static void copy(const void* old_p, void* new_p) noexcept {
        const auto* src = static_cast<const IECWStringVar<MaxLen>*>(old_p);
        auto* dst = static_cast<IECWStringVar<MaxLen>*>(new_p);
        dst->unforce();
        dst->set(src->get_underlying());
        if (src->is_forced()) {
            dst->force(src->get_forced_value());
        }
    }
};

template <typename PtrT>
struct PtrOps {
    static const void* read(const void*) noexcept { return nullptr; }
    static void write(void*, void*) noexcept {}
};

template <typename PointeeT>
struct PtrOps<PointeeT*> {
    static_assert(sizeof(PointeeT*) == sizeof(void*), "raw pointer size");
    static const void* read(const void* p) noexcept {
        const void* out = nullptr;
        std::memcpy(&out, p, sizeof(out));
        return out;
    }
    static void write(void* p, void* val) noexcept {
        std::memcpy(p, &val, sizeof(val));
    }
};

template <typename PointeeT>
struct PtrOps<IEC_Ptr<PointeeT>> {
    static_assert(sizeof(IEC_Ptr<PointeeT>) == sizeof(void*), "IEC_Ptr size");
    static const void* read(const void* p) noexcept {
        return static_cast<const IEC_Ptr<PointeeT>*>(p)->get_void();
    }
    static void write(void* p, void* val) noexcept {
        *static_cast<IEC_Ptr<PointeeT>*>(p) =
            IEC_Ptr<PointeeT>(reinterpret_cast<std::uintptr_t>(val));
    }
};

template <typename PointeeT>
struct PtrOps<IEC_REF_TO<PointeeT>> {
    static_assert(sizeof(IEC_REF_TO<PointeeT>) == sizeof(void*), "IEC_REF_TO size");
    static const void* read(const void* p) noexcept {
        return static_cast<const void*>(
            static_cast<const IEC_REF_TO<PointeeT>*>(p)->get());
    }
    static void write(void* p, void* val) noexcept {
        using Ptr = typename IEC_REF_TO<PointeeT>::pointer_type;
        static_cast<IEC_REF_TO<PointeeT>*>(p)->set(reinterpret_cast<Ptr>(val));
    }
};

template <typename PointeeT>
struct PtrOps<IEC_REFERENCE_TO<PointeeT>> {
    static_assert(sizeof(IEC_REFERENCE_TO<PointeeT>) == sizeof(void*),
                  "IEC_REFERENCE_TO size");
    static const void* read(const void* p) noexcept {
        return static_cast<const void*>(
            static_cast<const IEC_REFERENCE_TO<PointeeT>*>(p)->raw_ptr());
    }
    static void write(void* p, void* val) noexcept {
        using Ptr = typename IEC_REFERENCE_TO<PointeeT>::pointer_type;
        static_cast<IEC_REFERENCE_TO<PointeeT>*>(p)->bind_raw(
            reinterpret_cast<Ptr>(val));
    }
};

template <typename IfaceT>
struct PtrOps<IEC_ITF<IfaceT>> {
    static_assert(sizeof(IEC_ITF<IfaceT>) == sizeof(void*), "IEC_ITF size");
    static const void* read(const void* p) noexcept {
        return static_cast<const void*>(
            static_cast<const IEC_ITF<IfaceT>*>(p)->get());
    }
    static void write(void* p, void* val) noexcept {
        static_cast<IEC_ITF<IfaceT>*>(p)->bind(static_cast<IfaceT*>(val));
    }
};

template <typename T>
inline CopyValueFn field_copy_fn() noexcept {
    using CleanT = typename std::remove_cv<typename std::remove_reference<T>::type>::type;
    return &FieldOps<CleanT>::copy;
}

template <typename T>
inline ReadPtrFn ptr_read_fn() noexcept {
    using CleanT = typename std::remove_cv<typename std::remove_reference<T>::type>::type;
    return &PtrOps<CleanT>::read;
}

template <typename T>
inline WritePtrFn ptr_write_fn() noexcept {
    using CleanT = typename std::remove_cv<typename std::remove_reference<T>::type>::type;
    return &PtrOps<CleanT>::write;
}

inline size_t config_offset(const void* base, const void* member) noexcept {
    if (!base || !member) return 0u;
    const auto b = reinterpret_cast<std::uintptr_t>(base);
    const auto m = reinterpret_cast<std::uintptr_t>(member);
    return (m >= b) ? static_cast<size_t>(m - b) : 0u;
}

// ---------------------------------------------------------------------------
// Sorted lookup & migration helpers (zero allocation, safe on boundary pause)
// ---------------------------------------------------------------------------

namespace detail {

inline size_t str_len(const char* s) noexcept {
    size_t n = 0u;
    if (!s) return 0u;
    while (s[n] != '\0') ++n;
    return n;
}

inline int str_cmp(const char* a, const char* b) noexcept {
    if (a == b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    while (*a != '\0' && *a == *b) {
        ++a;
        ++b;
    }
    return static_cast<int>(static_cast<unsigned char>(*a)) -
           static_cast<int>(static_cast<unsigned char>(*b));
}

inline int str_ncmp(const char* a, const char* b, size_t n) noexcept {
    for (size_t i = 0u; i < n; ++i) {
        const unsigned char ca = a ? static_cast<unsigned char>(a[i]) : 0u;
        const unsigned char cb = b ? static_cast<unsigned char>(b[i]) : 0u;
        if (ca != cb) return static_cast<int>(ca) - static_cast<int>(cb);
        if (ca == 0u) return 0;
    }
    return 0;
}

inline void copy_cstr(char* dst, size_t cap, const char* src) noexcept {
    if (!dst || cap == 0u) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t i = 0u;
    for (; i + 1u < cap && src[i] != '\0'; ++i) {
        dst[i] = src[i];
    }
    dst[i] = '\0';
}

inline bool is_blocking_issue(uint32_t kind) noexcept {
    return kind == ISSUE_BAD_POINTER || kind == ISSUE_ACTIVE_MOTION_FB;
}

inline void push_issue(MigrateReport* rep,
                       uint32_t kind,
                       int32_t axis_id,
                       const char* path,
                       const char* detail_msg) noexcept {
    if (!rep) return;
    rep->total_issues++;
    if (!rep->issues || rep->issue_cap == 0u) return;
    uint32_t slot = rep->issue_cap;
    if (rep->issue_count < rep->issue_cap) {
        slot = rep->issue_count++;
    } else if (is_blocking_issue(kind)) {
        for (uint32_t i = rep->issue_cap; i > 0u; --i) {
            if (!is_blocking_issue(rep->issues[i - 1u].kind)) {
                slot = i - 1u;
                break;
            }
        }
    }
    if (slot >= rep->issue_cap) return;
    MigrateIssue& item = rep->issues[slot];
    item.kind = kind;
    item.axis_id = axis_id;
    copy_cstr(item.path, sizeof(item.path), path);
    copy_cstr(item.detail, sizeof(item.detail), detail_msg);
}

inline const FieldMeta* find_field(const LayoutMeta* meta, const char* path) noexcept {
    if (!meta || !meta->fields || !path) return nullptr;
    uint32_t lo = 0u;
    uint32_t hi = meta->field_count;
    while (lo < hi) {
        const uint32_t mid = lo + (hi - lo) / 2u;
        const int cmp = detail::str_cmp(meta->fields[mid].path, path);
        if (cmp < 0) {
            lo = mid + 1u;
        } else if (cmp > 0) {
            hi = mid;
        } else {
            return &meta->fields[mid];
        }
    }
    return nullptr;
}

inline const ObjectMeta* find_object(const LayoutMeta* meta, const char* path) noexcept {
    if (!meta || !meta->objects || !path) return nullptr;
    uint32_t lo = 0u;
    uint32_t hi = meta->object_count;
    while (lo < hi) {
        const uint32_t mid = lo + (hi - lo) / 2u;
        const int cmp = detail::str_cmp(meta->objects[mid].path, path);
        if (cmp < 0) {
            lo = mid + 1u;
        } else if (cmp > 0) {
            hi = mid;
        } else {
            return &meta->objects[mid];
        }
    }
    return nullptr;
}

inline const FieldMeta* find_suffixed_field(const LayoutMeta* meta,
                                            const char* prefix,
                                            const char* suffix,
                                            bool* out_overflow = nullptr) noexcept {
    char buf[PATH_LOOKUP_BUF_MAX];
    const size_t p_len = detail::str_len(prefix);
    const size_t s_len = detail::str_len(suffix);
    if (p_len == 0u || s_len == 0u) {
        return nullptr;
    }
    if (p_len + s_len + 1u > sizeof(buf)) {
        if (out_overflow) *out_overflow = true;
        return nullptr;
    }
    std::memcpy(buf, prefix, p_len);
    std::memcpy(buf + p_len, suffix, s_len);
    buf[p_len + s_len] = '\0';
    return find_field(meta, buf);
}

inline bool read_bool_field(const FieldMeta* f) noexcept {
    if (!f || !f->addr || f->type_tag != ::strucpp::debug::TAG_BOOL ||
        f->size < sizeof(IECVar<bool>)) {
        return false;
    }
    return static_cast<const IECVar<bool>*>(f->addr)->get();
}

inline int32_t read_axis_id_of_fb(const LayoutMeta* old_meta,
                                   const char* fb_path) noexcept {
    static const char* const kAxisSuffixes[] = {
        ".AXIS.AXISID",
        ".SLAVE.AXISID",
        ".AXESGROUP.GROUPID",
        ".AXISGROUP.GROUPID"
    };
    for (size_t i = 0u; i < sizeof(kAxisSuffixes) / sizeof(kAxisSuffixes[0]); ++i) {
        const FieldMeta* id_f = find_suffixed_field(old_meta, fb_path, kAxisSuffixes[i]);
        if (id_f && id_f->addr && id_f->type_tag == ::strucpp::debug::TAG_UINT &&
            id_f->size >= sizeof(IECVar<uint16_t>)) {
            return static_cast<int32_t>(
                static_cast<const IECVar<uint16_t>*>(id_f->addr)->get());
        }
    }
    return AXIS_ID_NONE;
}

inline bool is_motion_fb_active_or_enabled(const LayoutMeta* old_meta,
                                            const char* fb_path,
                                            const char* type_name,
                                            const char** out_flag) noexcept {
    static const char* const kPowerSuffixes[] = {
        ".ENABLE",
        ".STATUS",
        ".BUSY"
    };
    static const char* const kMotionSuffixes[] = {
        ".BUSY",
        ".BBUSY",
        ".BENABLE",
        ".ACTIVE",
        ".INGEAR",
        ".INSYNC",
        ".INVELOCITY",
        ".INOPERATION",
        ".INPHASING",
        ".LAT_BUSY",
        ".COUPLED",
        ".LAT_IN_GEAR",
        ".LAT_SYNC",
        ".FBMODEL.XBUSY"
    };
    const bool is_power =
        type_name && detail::str_cmp(type_name, "FB:MC_POWER") == 0;
    const char* const* suffixes = is_power ? kPowerSuffixes : kMotionSuffixes;
    const size_t count = is_power
        ? (sizeof(kPowerSuffixes) / sizeof(kPowerSuffixes[0]))
        : (sizeof(kMotionSuffixes) / sizeof(kMotionSuffixes[0]));
    for (size_t i = 0u; i < count; ++i) {
        bool overflow = false;
        const FieldMeta* f = find_suffixed_field(old_meta, fb_path, suffixes[i], &overflow);
        if (overflow) {
            if (out_flag) *out_flag = "path_too_long";
            return true;
        }
        if (f && read_bool_field(f)) {
            if (out_flag) *out_flag = suffixes[i] + 1;
            return true;
        }
    }
    return false;
}

inline bool span_contains(const void* base, size_t size, uintptr_t ptr, size_t* out_delta) noexcept {
    if (!base || size == 0u) return false;
    const uintptr_t b = reinterpret_cast<uintptr_t>(base);
    if (ptr >= b && (ptr - b) < size) {
        if (out_delta) *out_delta = static_cast<size_t>(ptr - b);
        return true;
    }
    return false;
}

template <size_t N>
inline const char* strip_prefix(const char* s, const char (&prefix)[N]) noexcept {
    const size_t plen = N - 1u;
    return (s && detail::str_ncmp(s, prefix, plen) == 0) ? (s + plen) : s;
}

inline const char* strip_ptr_prefix(const char* type_name) noexcept {
    if (!type_name) return "";
    const char* stripped = strip_prefix(type_name, "PTR:");
    if (stripped != type_name) return stripped;
    stripped = strip_prefix(type_name, "REF:");
    if (stripped != type_name) return stripped;
    stripped = strip_prefix(type_name, "REFERENCE:");
    if (stripped != type_name) return stripped;
    stripped = strip_prefix(type_name, "ITF:");
    if (stripped != type_name) return stripped;
    return type_name;
}

inline bool object_type_matches_pointee(const char* obj_type, const char* pointee_type) noexcept {
    if (!obj_type || !pointee_type || pointee_type[0] == '\0') return false;
    if (detail::str_cmp(obj_type, pointee_type) == 0) return true;
    const char* stripped = strip_prefix(obj_type, "FB:");
    if (stripped != obj_type && detail::str_cmp(stripped, pointee_type) == 0) return true;
    stripped = strip_prefix(obj_type, "STRUCT:");
    if (stripped != obj_type && detail::str_cmp(stripped, pointee_type) == 0) return true;
    return false;
}

inline bool resolve_internal_pointer(const LayoutMeta* old_meta,
                                     const LayoutMeta* new_meta,
                                     const FieldMeta* ptr_field,
                                     const void* old_ptr,
                                     bool* out_is_internal,
                                     void** out_new_ptr) noexcept {
    *out_is_internal = false;
    *out_new_ptr = const_cast<void*>(old_ptr);
    if (!old_ptr) {
        return true;
    }

    const uintptr_t raw = reinterpret_cast<uintptr_t>(old_ptr);
    size_t dummy_delta = 0u;
    bool in_old_storage = span_contains(old_meta->config_base, old_meta->instance_size, raw, &dummy_delta);

    const bool is_interface = ptr_field && ptr_field->ptr_kind == PTR_INTERFACE;
    if (is_interface) {
        const char* expected_type = ptr_field->type_name;
        for (uint32_t i = 0u; i < old_meta->object_count; ++i) {
            const ObjectMeta& obj = old_meta->objects[i];
            if ((obj.flags & OBJ_IS_BASE) == 0u || obj.addr != old_ptr) {
                continue;
            }
            if (detail::str_cmp(obj.type_name, expected_type) != 0) {
                continue;
            }
            *out_is_internal = true;
            const ObjectMeta* new_obj = find_object(new_meta, obj.path);
            if (!new_obj || (new_obj->flags & OBJ_IS_BASE) == 0u ||
                detail::str_cmp(obj.type_name, new_obj->type_name) != 0) {
                return false;
            }
            *out_new_ptr = new_obj->addr;
            return true;
        }
        for (uint32_t i = 0u; i < old_meta->object_count && !in_old_storage; ++i) {
            size_t d = 0u;
            if (span_contains(old_meta->objects[i].addr, old_meta->objects[i].size, raw, &d)) {
                in_old_storage = true;
            }
        }
        for (uint32_t i = 0u; i < old_meta->field_count && !in_old_storage; ++i) {
            size_t d = 0u;
            if (span_contains(old_meta->fields[i].addr, old_meta->fields[i].size, raw, &d)) {
                in_old_storage = true;
            }
        }
        if (in_old_storage) {
            *out_is_internal = true;
            return false;
        }
        return true;
    }

    const char* pointee = strip_ptr_prefix(ptr_field ? ptr_field->type_name : "");

    // Prefer an exact/typed ObjectMeta match when pointing at a composite object.
    const ObjectMeta* best_obj = nullptr;
    size_t best_obj_delta = 0u;
    for (uint32_t i = 0u; i < old_meta->object_count; ++i) {
        const ObjectMeta& obj = old_meta->objects[i];
        size_t delta = 0u;
        if (!span_contains(obj.addr, obj.size, raw, &delta)) continue;
        in_old_storage = true;
        if ((obj.flags & OBJ_IS_PROGRAM) != 0u || detail::str_ncmp(obj.type_name, "ITF:", 4u) == 0) continue;
        if (object_type_matches_pointee(obj.type_name, pointee) &&
            (!best_obj || obj.size < best_obj->size)) {
            best_obj = &obj;
            best_obj_delta = delta;
        }
    }
    if (best_obj) {
        *out_is_internal = true;
        if ((best_obj->flags & (OBJ_IS_STRUCT | OBJ_IS_FB)) != 0u && best_obj_delta != 0u) {
            return false;
        }
        const ObjectMeta* new_obj = find_object(new_meta, best_obj->path);
        if (!new_obj || detail::str_cmp(best_obj->type_name, new_obj->type_name) != 0 || best_obj_delta >= new_obj->size) {
            return false;
        }
        *out_new_ptr = static_cast<uint8_t*>(new_obj->addr) + best_obj_delta;
        return true;
    }

    // Check FieldMeta spans (also discovers non-config globals outside g_config).
    const FieldMeta* best_field = nullptr;
    size_t best_delta = 0u;
    for (uint32_t i = 0u; i < old_meta->field_count; ++i) {
        const FieldMeta& f = old_meta->fields[i];
        size_t delta = 0u;
        if (!span_contains(f.addr, f.size, raw, &delta)) continue;
        in_old_storage = true;
        if (!best_field || f.size < best_field->size) {
            best_field = &f;
            best_delta = delta;
        }
    }

    if (!in_old_storage) {
        // Points outside old instance and globals (e.g. MMIO/heap/host buffer).
        return true;
    }

    *out_is_internal = true;
    if (best_field) {
        const FieldMeta* new_target = find_field(new_meta, best_field->path);
        if (!new_target || detail::str_cmp(best_field->type_name, new_target->type_name) != 0 ||
            best_field->size != new_target->size || best_delta >= new_target->size) {
            return false;
        }
        *out_new_ptr = static_cast<uint8_t*>(new_target->addr) + best_delta;
        return true;
    }

    // Fallback to smallest non-program ObjectMeta span.
    for (uint32_t i = 0u; i < old_meta->object_count; ++i) {
        const ObjectMeta& obj = old_meta->objects[i];
        size_t delta = 0u;
        if ((obj.flags & (OBJ_IS_PROGRAM | OBJ_IS_BASE)) != 0u) continue;
        if (!span_contains(obj.addr, obj.size, raw, &delta)) continue;
        if (!best_obj || obj.size < best_obj->size) {
            best_obj = &obj;
            best_obj_delta = delta;
        }
    }
    if (best_obj) {
        if ((best_obj->flags & (OBJ_IS_STRUCT | OBJ_IS_FB)) != 0u && best_obj_delta != 0u) {
            return false;
        }
        const ObjectMeta* new_obj = find_object(new_meta, best_obj->path);
        if (!new_obj || detail::str_cmp(best_obj->type_name, new_obj->type_name) != 0 || best_obj_delta >= new_obj->size) {
            return false;
        }
        *out_new_ptr = static_cast<uint8_t*>(new_obj->addr) + best_obj_delta;
        return true;
    }
    return false;
}

}  // namespace detail

inline int32_t migrate_layout(const LayoutMeta* old_meta,
                              const LayoutMeta* new_meta,
                              MigrateReport* report,
                              bool dry_run) noexcept {
    MigrateReport local_rep{};
    MigrateReport* rep = report ? report : &local_rep;
    MigrateIssue* saved_issues = rep->issues;
    const uint32_t saved_cap = rep->issue_cap;
    std::memset(rep, 0, sizeof(*rep));
    rep->issues = saved_issues;
    rep->issue_cap = saved_cap;

    if (!old_meta || !new_meta || old_meta->version != LAYOUT_VERSION || new_meta->version != LAYOUT_VERSION) {
        return -1;
    }

    // Phase 1a: Motion FB protection — never silently drop/retype active or enabled motion FBs.
    for (uint32_t i = 0u; i < old_meta->object_count; ++i) {
        const ObjectMeta& old_obj = old_meta->objects[i];
        if ((old_obj.flags & (OBJ_IS_MOTION_FB | OBJ_IS_BASE)) != OBJ_IS_MOTION_FB) continue;
        const ObjectMeta* new_obj = detail::find_object(new_meta, old_obj.path);
        const bool deleted = (new_obj == nullptr);
        const bool retyped = (!deleted && detail::str_cmp(old_obj.type_name, new_obj->type_name) != 0);
        if (!deleted && !retyped) continue;

        const char* active_flag = nullptr;
        if (detail::is_motion_fb_active_or_enabled(old_meta, old_obj.path, old_obj.type_name, &active_flag)) {
            const int32_t axis_id = detail::read_axis_id_of_fb(old_meta, old_obj.path);
            char msg[ISSUE_TEXT_MAX];
            detail::copy_cstr(msg, sizeof(msg),
                              deleted ? "deleted active motion FB (" : "retyped active motion FB (");
            const size_t len = detail::str_len(msg);
            detail::copy_cstr(msg + len, sizeof(msg) - len, active_flag ? active_flag : "active");
            const size_t len2 = detail::str_len(msg);
            detail::copy_cstr(msg + len2, sizeof(msg) - len2, "=TRUE)");
            rep->active_motion_conflicts++;
            detail::push_issue(rep, ISSUE_ACTIVE_MOTION_FB, axis_id, old_obj.path, msg);
        }
    }

    // Phase 1b: Validate matching, added, type-changed fields and resolve internal pointers
    // before mutating a single byte in new_meta.
    for (uint32_t i = 0u; i < new_meta->field_count; ++i) {
        const FieldMeta& nf = new_meta->fields[i];
        const FieldMeta* of = detail::find_field(old_meta, nf.path);
        if (!of) {
            rep->added_fields++;
            detail::push_issue(rep, ISSUE_ADDED, AXIS_ID_NONE, nf.path, "added field");
            continue;
        }
        if (of->size != nf.size || detail::str_cmp(of->type_name, nf.type_name) != 0) {
            rep->type_changed_fields++;
            detail::push_issue(rep, ISSUE_TYPE_CHANGED, AXIS_ID_NONE, nf.path, "type changed (reset to init)");
            continue;
        }
        rep->matched_fields++;
        if (nf.ptr_kind != PTR_NONE && (nf.flags & FIELD_READONLY) == 0u && of->read_ptr && nf.write_ptr) {
            const void* old_ptr = of->read_ptr(of->addr);
            bool is_internal = false;
            void* relocated = nullptr;
            if (!detail::resolve_internal_pointer(old_meta, new_meta, of, old_ptr, &is_internal, &relocated)) {
                rep->bad_pointers++;
                detail::push_issue(rep, ISSUE_BAD_POINTER, AXIS_ID_NONE, nf.path,
                                   "unmappable internal pointer");
            }
        }
    }

    for (uint32_t i = 0u; i < old_meta->field_count; ++i) {
        const FieldMeta& of = old_meta->fields[i];
        if (!detail::find_field(new_meta, of.path)) {
            rep->removed_fields++;
            detail::push_issue(rep, ISSUE_REMOVED, AXIS_ID_NONE, of.path, "removed field");
        }
    }

    if (rep->active_motion_conflicts > 0u || rep->bad_pointers > 0u) {
        return -1;
    }
    if (dry_run) {
        return 0;
    }

    // Phase 2: Copy all validated fields into new instance only; old instance stays immutable.
    for (uint32_t i = 0u; i < new_meta->field_count; ++i) {
        const FieldMeta& nf = new_meta->fields[i];
        if ((nf.flags & FIELD_READONLY) != 0u) continue;
        const FieldMeta* of = detail::find_field(old_meta, nf.path);
        if (!of || of->size != nf.size || detail::str_cmp(of->type_name, nf.type_name) != 0) continue;

        if (nf.ptr_kind != PTR_NONE) {
            if (!of->read_ptr || !nf.write_ptr) continue;
            const void* old_ptr = of->read_ptr(of->addr);
            bool is_internal = false;
            void* relocated = nullptr;
            if (!detail::resolve_internal_pointer(old_meta, new_meta, of, old_ptr, &is_internal, &relocated)) {
                return -1;
            }
            nf.write_ptr(nf.addr, relocated);
            if (is_internal) {
                rep->relocated_pointers++;
            }
        } else if (nf.copy_fn) {
            nf.copy_fn(of->addr, nf.addr);
        }
    }

    return 0;
}

}  // namespace online_change
}  // namespace strucpp

#endif  // __AVR__
