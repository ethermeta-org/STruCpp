// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2025 Autonomy®
// This file is part of the STruC++ Runtime Library and is covered by the
// STruC++ Runtime Library Exception. See COPYING.RUNTIME for details.
/**
 * STruC++ Runtime - IEC Pointer Type
 *
 * Provides IEC_Ptr<T>, a smart pointer wrapper that handles the type-punning
 * semantics of IEC 61131-3 POINTER TO. In CODESYS, POINTER TO BYTE is commonly
 * used as a universal memory pointer (like void*) and ADR() can return any
 * address that is freely assigned to any pointer type.
 *
 * IEC_Ptr<T> stores a void* internally and provides:
 * - Construction/assignment from any pointer type (cross-type OK)
 * - Construction/assignment from other IEC_Ptr<U> (cross-type OK)
 * - Dereference as T& / T*
 * - Pointer arithmetic in units of sizeof(T)
 * - Conversion to integral types (for CODESYS-style address math)
 * - Comparison operators (same-type and cross-type)
 */

#pragma once

#include <cstdint>
#include <cstddef>
#include <type_traits>

#include "iec_fault.hpp"   // STRUCPP_HAS_EXCEPTIONS, IecFault, iec_runtime_fault
#if STRUCPP_HAS_EXCEPTIONS
#include <stdexcept>
#endif

namespace strucpp {

// Forward declare IECVar for arithmetic overloads
template<typename T> class IECVar;

template<typename T>
class IEC_Ptr {
    void* ptr_;

    void* load_ptr() const noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        return __atomic_load_n(&ptr_, __ATOMIC_ACQUIRE);
#else
        return ptr_;
#endif
    }

    void store_ptr(void* p) noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        __atomic_store_n(&ptr_, p, __ATOMIC_RELEASE);
#else
        ptr_ = p;
#endif
    }

    void* load_nonnull() const {
        void* p = load_ptr();
        if (!p) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::runtime_error("Null pointer dereference");
#else
            iec_runtime_fault(IecFault::NullReference);
#endif
        }
        return p;
    }

public:
    using element_type = T;

    // Constructors
    IEC_Ptr() noexcept : ptr_(nullptr) {}
    IEC_Ptr(std::nullptr_t) noexcept : ptr_(nullptr) {}
    IEC_Ptr(const IEC_Ptr& other) noexcept : ptr_(other.load_ptr()) {}

    // Construct from any raw pointer
    template<typename U>
    IEC_Ptr(U* p) noexcept : ptr_(const_cast<void*>(static_cast<const volatile void*>(p))) {}

    // Construct from another IEC_Ptr (cross-type)
    template<typename U>
    IEC_Ptr(IEC_Ptr<U> other) noexcept : ptr_(other.get_void()) {}

    // Construct from an integer address (e.g. __XWORD/ULINT from ADR()).
    // `IEC_XWORD` implicitly converts to its underlying integer, which
    // converts to uintptr_t here — the typed pointer round-trips the address.
    explicit IEC_Ptr(std::uintptr_t addr) noexcept
        : ptr_(reinterpret_cast<void*>(addr)) {}

    IEC_Ptr& operator=(const IEC_Ptr& other) noexcept {
        store_ptr(other.load_ptr());
        return *this;
    }

    // Assignment from any raw pointer
    template<typename U>
    IEC_Ptr& operator=(U* p) noexcept {
        store_ptr(const_cast<void*>(static_cast<const volatile void*>(p)));
        return *this;
    }

    // Assignment from another IEC_Ptr (cross-type)
    template<typename U>
    IEC_Ptr& operator=(IEC_Ptr<U> other) noexcept {
        store_ptr(other.get_void());
        return *this;
    }

    IEC_Ptr& operator=(std::nullptr_t) noexcept {
        store_ptr(nullptr);
        return *this;
    }

    // Assignment from an integer address (e.g. `ptr := _TMP` where the temp is
    // __XWORD/ULINT from ADR()). The address is reinterpreted to the typed
    // pointer; the source integer carries a pointer-width value.
    IEC_Ptr& operator=(std::uintptr_t addr) noexcept {
        store_ptr(reinterpret_cast<void*>(addr));
        return *this;
    }

    // Null-fault helper: a dereference of an unassigned (NULL) POINTER TO
    // raises a clean fault instead of an undefined access — throw on exception
    // targets (the runtime catches it and stops just the faulting task), or
    // iec_runtime_fault(IecFault::NullReference) on -fno-exceptions MCU targets
    // (where there is no MMU to trap a null deref, so the unchecked access would
    // silently read/write address 0). Mirrors REF_TO's NullReferenceException.
    void __fault_if_null() const {
        (void)load_nonnull();
    }

    // Dereference (single atomic load + null check — no TOCTOU)
    T& operator*() const { return *static_cast<T*>(load_nonnull()); }
    T* operator->() const { return static_cast<T*>(load_nonnull()); }

    // Subscript (pointer[n]) — null-checked base (the offset itself is
    // unbounded raw pointer arithmetic, as in C).
    T& operator[](std::ptrdiff_t n) const {
        return *(static_cast<T*>(load_nonnull()) + n);
    }

    // Bounds-checked accessor used by codegen's subscript path. A POINTER TO has
    // no bounds metadata, so this matches operator[]: null-checked base with
    // unbounded raw pointer arithmetic (as in C).
    T& at(std::ptrdiff_t n) const {
        return *(static_cast<T*>(load_nonnull()) + n);
    }

    // Raw access
    T* get() const noexcept { return static_cast<T*>(load_ptr()); }
    void* get_void() const noexcept { return load_ptr(); }

    void* offset_ptr(std::ptrdiff_t n, bool subtract) const noexcept {
        void* p = load_ptr();
        if (n == 0) {
            return p;
        }
        const std::uintptr_t base = reinterpret_cast<std::uintptr_t>(p);
        const std::uintptr_t delta = static_cast<std::uintptr_t>(n) * sizeof(T);
        return reinterpret_cast<void*>(subtract ? (base - delta) : (base + delta));
    }

    // Pointer arithmetic (in units of sizeof(T))
    // Use templates to directly match any integral type, avoiding
    // ambiguity with the integral conversion operator.
    template<typename N, std::enable_if_t<std::is_integral<N>::value, int> = 0>
    IEC_Ptr operator+(N n) const noexcept {
        return IEC_Ptr(reinterpret_cast<std::uintptr_t>(offset_ptr(static_cast<std::ptrdiff_t>(n), false)));
    }

    template<typename N, std::enable_if_t<std::is_integral<N>::value, int> = 0>
    IEC_Ptr operator-(N n) const noexcept {
        return IEC_Ptr(reinterpret_cast<std::uintptr_t>(offset_ptr(static_cast<std::ptrdiff_t>(n), true)));
    }

    // Arithmetic with IECVar-wrapped integral types (unwrap the value)
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    IEC_Ptr operator+(const IECVar<U>& n) const noexcept {
        return IEC_Ptr(reinterpret_cast<std::uintptr_t>(offset_ptr(static_cast<std::ptrdiff_t>(n.get()), false)));
    }

    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    IEC_Ptr operator-(const IECVar<U>& n) const noexcept {
        return IEC_Ptr(reinterpret_cast<std::uintptr_t>(offset_ptr(static_cast<std::ptrdiff_t>(n.get()), true)));
    }

    template<typename N, std::enable_if_t<std::is_integral<N>::value, int> = 0>
    IEC_Ptr& operator+=(N n) noexcept {
        store_ptr(offset_ptr(static_cast<std::ptrdiff_t>(n), false));
        return *this;
    }

    template<typename N, std::enable_if_t<std::is_integral<N>::value, int> = 0>
    IEC_Ptr& operator-=(N n) noexcept {
        store_ptr(offset_ptr(static_cast<std::ptrdiff_t>(n), true));
        return *this;
    }

    // Pre/post increment/decrement
    IEC_Ptr& operator++() noexcept {
        store_ptr(offset_ptr(1, false));
        return *this;
    }

    IEC_Ptr operator++(int) noexcept {
        IEC_Ptr tmp = *this;
        store_ptr(offset_ptr(1, false));
        return tmp;
    }

    IEC_Ptr& operator--() noexcept {
        store_ptr(offset_ptr(1, true));
        return *this;
    }

    IEC_Ptr operator--(int) noexcept {
        IEC_Ptr tmp = *this;
        store_ptr(offset_ptr(1, true));
        return tmp;
    }

    // Conversion to integral types (for CODESYS pointer-to-DWORD patterns)
    // This enables: DWORD_VAR := PT; (store address as integer)
    // Must NOT be implicit to avoid ambiguity with operator+ etc.
    // Use to_addr() for explicit conversion instead.
    uintptr_t to_addr() const noexcept {
        return reinterpret_cast<uintptr_t>(load_ptr());
    }

    // Conversion to bool (for null checks)
    explicit operator bool() const noexcept { return load_ptr() != nullptr; }

    // Same-type comparison
    bool operator==(IEC_Ptr other) const noexcept { return load_ptr() == other.load_ptr(); }
    bool operator!=(IEC_Ptr other) const noexcept { return load_ptr() != other.load_ptr(); }
    bool operator<(IEC_Ptr other) const noexcept { return load_ptr() < other.load_ptr(); }
    bool operator>(IEC_Ptr other) const noexcept { return load_ptr() > other.load_ptr(); }
    bool operator<=(IEC_Ptr other) const noexcept { return load_ptr() <= other.load_ptr(); }
    bool operator>=(IEC_Ptr other) const noexcept { return load_ptr() >= other.load_ptr(); }

    // Cross-type IEC_Ptr comparison
    template<typename U>
    bool operator==(IEC_Ptr<U> other) const noexcept { return load_ptr() == other.get_void(); }
    template<typename U>
    bool operator!=(IEC_Ptr<U> other) const noexcept { return load_ptr() != other.get_void(); }
    template<typename U>
    bool operator<(IEC_Ptr<U> other) const noexcept { return load_ptr() < other.get_void(); }
    template<typename U>
    bool operator>(IEC_Ptr<U> other) const noexcept { return load_ptr() > other.get_void(); }
    template<typename U>
    bool operator<=(IEC_Ptr<U> other) const noexcept { return load_ptr() <= other.get_void(); }
    template<typename U>
    bool operator>=(IEC_Ptr<U> other) const noexcept { return load_ptr() >= other.get_void(); }

    // Comparison with nullptr
    bool operator==(std::nullptr_t) const noexcept { return load_ptr() == nullptr; }
    bool operator!=(std::nullptr_t) const noexcept { return load_ptr() != nullptr; }

    // Comparison with IECVar<integer> (for CODESYS: PT < DWORD_END)
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator<(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(load_ptr()) < static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator>(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(load_ptr()) > static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator<=(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(load_ptr()) <= static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator>=(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(load_ptr()) >= static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator==(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(load_ptr()) == static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator!=(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(load_ptr()) != static_cast<uintptr_t>(other.get());
    }
};

// Reverse comparison: nullptr == IEC_Ptr
template<typename T>
bool operator==(std::nullptr_t, IEC_Ptr<T> p) noexcept { return p == nullptr; }
template<typename T>
bool operator!=(std::nullptr_t, IEC_Ptr<T> p) noexcept { return p != nullptr; }

// Arithmetic: n + ptr (reverse order)
template<typename T>
IEC_Ptr<T> operator+(std::ptrdiff_t n, IEC_Ptr<T> p) noexcept { return p + n; }

} // namespace strucpp
