// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2025 Autonomy®
// This file is part of the STruC++ Runtime Library and is covered by the
// STruC++ Runtime Library Exception. See COPYING.RUNTIME for details.
//
// ============================================================================
// WARNING: KEEP THIS HEADER C++14-CLEAN.
// ----------------------------------------------------------------------------
// strucpp targets C++17 and its EMITTED code is compiled as C++17 — but this
// header is part of the C/C++ Function Block include chain, which is NOT.
// OpenPLC Editor's Arduino flow emits `c_blocks_code.cpp`, including
// `iec_var.hpp` + `iec_string.hpp` (which transitively pull in `iec_traits.hpp`
// and `iec_types.hpp`). That translation unit is compiled under whatever
// `-std=` the Arduino core picks, and every mbed-based core — Nano RP2040
// Connect, Nano 33 BLE, Opta, GIGA, Portenta, Edge — hard-codes `-std=gnu++14`.
// So any C++17/20 construct reachable from here breaks the user's C/C++ POU
// build, even though the rest of strucpp is happily on C++17.
//
// In this header (and anything it includes) do NOT use C++17/20 features
// unguarded. In particular:
//   * `std::trait_v<T>`                -> `std::trait<T>::value`
//   * `if constexpr`                  -> SFINAE / tag dispatch
//   * inline variables / `inline constexpr`
//   * `auto` non-type template params -> typed NTTPs
//   * C++17/20 library headers (<optional>, <variant>, <string_view>,
//     <concepts>, ...) -> include ONLY behind `#if __cplusplus >= ...`
//     (see the guarded <concepts> block in iec_types.hpp for the pattern).
//
// Boundary introduced in commit be85d8a. If you change which headers
// `c_blocks_code.cpp` pulls in, update this set of warnings accordingly.
// ============================================================================
/**
 * STruC++ Runtime - IEC Variable Wrapper
 *
 * This header defines the IECVar template class that wraps IEC types
 * with support for variable forcing (a key OpenPLC feature).
 *
 * Located variables (AT %IX0.0, etc.) use this same wrapper, and the
 * raw_ptr() method provides access to the underlying storage for
 * runtime binding to I/O image tables.
 */

#pragma once

#include "iec_types.hpp"
#include "iec_fault.hpp"
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#if STRUCPP_HAS_EXCEPTIONS
#include <stdexcept>
#endif
#include <type_traits>
#include <utility>

#ifndef STRUCPP_UNLIKELY
#  if defined(__GNUC__) || defined(__clang__)
#    define STRUCPP_UNLIKELY(x) __builtin_expect(!!(x), 0)
#    define STRUCPP_COLD_NOINLINE __attribute__((cold, noinline))
#  else
#    define STRUCPP_UNLIKELY(x) (x)
#    define STRUCPP_COLD_NOINLINE
#  endif
#endif

namespace strucpp {

// Forward declaration for pointer-to-integer assignment & traits
template<typename T> class IEC_Ptr;
template<typename T> class IECVar;

namespace detail {

[[noreturn]] STRUCPP_COLD_NOINLINE inline void iec_throw_div_by_zero() {
#if STRUCPP_HAS_EXCEPTIONS
    throw std::domain_error("Division by zero");
#else
    iec_runtime_fault(IecFault::DivisionByZero, "division or modulo by zero");
#endif
}

[[noreturn]] STRUCPP_COLD_NOINLINE inline void iec_throw_div_overflow() {
#if STRUCPP_HAS_EXCEPTIONS
    throw std::overflow_error("Integer division overflow");
#else
    iec_runtime_fault(IecFault::NumericOverflow, "signed integer division overflow");
#endif
}

template<typename T>
constexpr inline T iec_checked_div_val(T a, T b, std::true_type /*integral*/, std::true_type /*signed*/) {
    if (STRUCPP_UNLIKELY(b == static_cast<T>(0))) {
        iec_throw_div_by_zero();
    }
    if (STRUCPP_UNLIKELY(a == std::numeric_limits<T>::min() && b == static_cast<T>(-1))) {
        iec_throw_div_overflow();
    }
    return static_cast<T>(a / b);
}

template<typename T>
constexpr inline T iec_checked_div_val(T a, T b, std::true_type /*integral*/, std::false_type /*unsigned*/) {
    if (STRUCPP_UNLIKELY(b == static_cast<T>(0))) {
        iec_throw_div_by_zero();
    }
    return static_cast<T>(a / b);
}

template<typename T, typename Unused>
constexpr inline T iec_checked_div_val(T a, T b, std::false_type /*floating*/, Unused) noexcept {
    return a / b;
}

template<typename T>
constexpr inline T iec_checked_mod_val(T a, T b, std::true_type /*signed*/) {
    if (STRUCPP_UNLIKELY(b == static_cast<T>(0))) {
        iec_throw_div_by_zero();
    }
    if (STRUCPP_UNLIKELY(a == std::numeric_limits<T>::min() && b == static_cast<T>(-1))) {
        return static_cast<T>(0);
    }
    return static_cast<T>(a % b);
}

template<typename T>
constexpr inline T iec_checked_mod_val(T a, T b, std::false_type /*unsigned*/) {
    if (STRUCPP_UNLIKELY(b == static_cast<T>(0))) {
        iec_throw_div_by_zero();
    }
    return static_cast<T>(a % b);
}

#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
typedef uint8_t  atomic_u8_t  __attribute__((__may_alias__));
typedef uint16_t atomic_u16_t __attribute__((__may_alias__));
typedef uint32_t atomic_u32_t __attribute__((__may_alias__));
typedef uint64_t atomic_u64_t __attribute__((__may_alias__));

template<std::size_t N> struct atomic_uint_for;
template<> struct atomic_uint_for<1> { using type = atomic_u8_t; };
template<> struct atomic_uint_for<2> { using type = atomic_u16_t; };
template<> struct atomic_uint_for<4> { using type = atomic_u32_t; };
template<> struct atomic_uint_for<8> { using type = atomic_u64_t; };

template<typename T>
struct is_atomic_scalar : std::integral_constant<bool,
    std::is_trivially_copyable<T>::value &&
    (sizeof(T) == 1 || sizeof(T) == 2 || sizeof(T) == 4 || sizeof(T) == 8) &&
    (alignof(T) >= sizeof(T))> {};

template<typename T>
inline T atomic_load_impl(const T& slot, std::true_type) noexcept {
    using U = typename atomic_uint_for<sizeof(T)>::type;
    static_assert(sizeof(T) == sizeof(U), "atomic scalar width mismatch");
    static_assert(alignof(T) >= alignof(U), "atomic scalar alignment insufficient");
    const U bits = __atomic_load_n(reinterpret_cast<const U*>(&slot), __ATOMIC_ACQUIRE);
    T out;
    std::memcpy(static_cast<void*>(&out), &bits, sizeof(T));
    return out;
}

template<typename T>
inline T atomic_load_impl(const T& slot, std::false_type) noexcept {
    return slot;
}

template<typename T>
inline void atomic_store_impl(T& slot, T v, std::true_type) noexcept {
    using U = typename atomic_uint_for<sizeof(T)>::type;
    static_assert(sizeof(T) == sizeof(U), "atomic scalar width mismatch");
    static_assert(alignof(T) >= alignof(U), "atomic scalar alignment insufficient");
    U bits = 0;
    std::memcpy(&bits, static_cast<const void*>(&v), sizeof(T));
    __atomic_store_n(reinterpret_cast<U*>(&slot), bits, __ATOMIC_RELEASE);
}

template<typename T>
inline void atomic_store_impl(T& slot, T v, std::false_type) noexcept {
    slot = v;
}

template<typename T>
inline T atomic_load_scalar(const T& slot) noexcept {
    return atomic_load_impl(slot, is_atomic_scalar<T>{});
}

template<typename T>
inline void atomic_store_scalar(T& slot, T v) noexcept {
    atomic_store_impl(slot, v, is_atomic_scalar<T>{});
}

inline bool atomic_load_bool(const bool& flag) noexcept {
    static_assert(sizeof(bool) == sizeof(atomic_u8_t), "bool must be 1 byte");
    static_assert(alignof(bool) >= alignof(atomic_u8_t), "bool alignment");
    return __atomic_load_n(reinterpret_cast<const atomic_u8_t*>(&flag), __ATOMIC_ACQUIRE) != 0;
}

inline void atomic_store_bool(bool& flag, bool v) noexcept {
    static_assert(sizeof(bool) == sizeof(atomic_u8_t), "bool must be 1 byte");
    static_assert(alignof(bool) >= alignof(atomic_u8_t), "bool alignment");
    __atomic_store_n(reinterpret_cast<atomic_u8_t*>(&flag),
                     static_cast<uint8_t>(v ? 1u : 0u), __ATOMIC_RELEASE);
}

template<typename T>
inline void atomic_write_bit_impl(T& slot, unsigned bit, bool bit_val, std::true_type) noexcept {
    if (bit >= sizeof(T) * 8u) return;
    using U = typename atomic_uint_for<sizeof(T)>::type;
    const U mask = static_cast<U>(U{1} << bit);
    if (bit_val) {
        __atomic_fetch_or(reinterpret_cast<U*>(&slot), mask, __ATOMIC_ACQ_REL);
    } else {
        __atomic_fetch_and(reinterpret_cast<U*>(&slot), static_cast<U>(~mask), __ATOMIC_ACQ_REL);
    }
}

template<typename T>
inline void atomic_write_bit_impl(T&, unsigned, bool, std::false_type) noexcept {}

template<typename T>
inline void atomic_write_bit_scalar(T& slot, unsigned bit, bool bit_val) noexcept {
    using CanBit = std::integral_constant<bool,
        std::is_integral<T>::value && !std::is_same<T, bool>::value && is_atomic_scalar<T>::value>;
    atomic_write_bit_impl(slot, bit, bit_val, CanBit{});
}
#endif

template<typename T>
inline void plain_write_bit_impl(T& slot, unsigned bit, bool bit_val, std::true_type) noexcept {
    if (bit >= sizeof(T) * 8u) return;
    using U = typename std::make_unsigned<T>::type;
    const U mask = static_cast<U>(U{1} << bit);
    const U cur = static_cast<U>(slot);
    slot = static_cast<T>(bit_val ? (cur | mask) : (cur & static_cast<U>(~mask)));
}

template<typename T>
inline void plain_write_bit_impl(T&, unsigned, bool, std::false_type) noexcept {}

}  // namespace detail

// =============================================================================
// IEC Variable Wrapper
// =============================================================================

/**
 * Template wrapper for IEC variables with forcing support.
 *
 * This class wraps any IEC type and provides:
 * - Normal get/set operations
 * - Variable forcing (override value for debugging/testing)
 * - Implicit conversion for natural syntax
 * - Arithmetic operators for numeric types
 *
 * @tparam T The underlying C++ type (e.g., int16_t for INT)
 */
template<typename T>
class IECVar {
public:
    using value_type = T;

    // =========================================================================
    // Constructors
    // =========================================================================

    /** Default constructor - initializes to zero/false */
    IECVar() noexcept : value_{}, forced_{false}, forced_value_{} {}

    /** Construct with initial value (non-explicit to allow IEC_INT val = 10 syntax) */
    IECVar(T v) noexcept : value_{v}, forced_{false}, forced_value_{} {}

    /** Construct pointer-width integer IECVar (__XWORD / ULINT / LWORD) from a
     *  raw pointer produced by ADR(x) when passed directly to a __XWORD param. */
    template<typename U, typename V = T, std::enable_if_t<
        std::is_integral<V>::value && sizeof(V) >= sizeof(std::uintptr_t)
        && !std::is_same<V, bool>::value, int> = 0>
    IECVar(const U* p) noexcept
        : value_{static_cast<T>(reinterpret_cast<std::uintptr_t>(p))},
          forced_{false}, forced_value_{} {}

    /** Cross-type converting constructor: IECVar<SINT_t> → IECVar<INT_t> etc.
     *  Enables implicit widening when struct fields (now IECVar-wrapped) are passed
     *  to functions expecting a wider IECVar type. Without this, C++ would need
     *  two user-defined conversions (IECVar<U>→U→T→IECVar<T>) which is disallowed. */
    template<typename U, std::enable_if_t<
        std::is_convertible<U, T>::value && !std::is_same<U, T>::value, int> = 0>
    IECVar(const IECVar<U>& other) noexcept
        : value_{static_cast<T>(other.get())}, forced_{false}, forced_value_{} {}

    /** Copy constructor — fresh IECVar starts unforced regardless of source. */
    IECVar(const IECVar& other) noexcept
        : value_{other.get()}, forced_{false}, forced_value_{} {}

    /** Move constructor — same semantics as copy. */
    IECVar(IECVar&& other) noexcept
        : value_{other.get()}, forced_{false}, forced_value_{} {}

    /**
     * Copy assignment.
     *
     * Assigning FROM another IECVar must go through `set()` so forcing
     * state is preserved on the destination. A memberwise copy would
     * clobber `forced_` / `forced_value_`, silently unforcing variables
     * that the debugger is holding — precisely what generated PLC code
     * does every scan cycle with `BLINK := TOF0.Q`.
     */
    IECVar& operator=(const IECVar& other) noexcept {
        set(other.get());
        return *this;
    }

    /** Move assignment — same semantics as copy. */
    IECVar& operator=(IECVar&& other) noexcept {
        set(other.get());
        return *this;
    }

    // =========================================================================
    // Value Access
    // =========================================================================

    /**
     * Get the current value.
     * Returns the forced value if forcing is active, otherwise the normal value.
     */
    T get() const noexcept {
        return STRUCPP_FORCED(forced_) ? forced_value_ : value_;
    }

    /**
     * Set the value.
     * If forcing is active, the set is ignored. value_ stays the underlying
     * value; readers that must observe the force use get() or read_ptr().
     */
    void set(T v) noexcept {
        if (!STRUCPP_FORCED(forced_)) {
            value_ = v;
        }
    }

    /**
     * Get the underlying value (ignoring forcing).
     * Useful for debugging to see what the program would have set.
     */
    T get_underlying() const noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        return detail::atomic_load_scalar(value_);
#else
        return value_;
#endif
    }

    /**
     * Lock-free cross-task atomic read/write helpers used by GlobalVar<IECVar<T>>.
     * Enforces release/acquire ordering on forced_ and bit-cast width-matched
     * atomic loads/stores on value_ and forced_value_ (never treating the full
     * 24-byte IECVar<LREAL> wrapper as a single 8-byte object).
     */
    T atomic_get() const noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        if (STRUCPP_FORCED(detail::atomic_load_bool(forced_))) {
            return detail::atomic_load_scalar(forced_value_);
        }
        return detail::atomic_load_scalar(value_);
#else
        return get();
#endif
    }

    void atomic_set(T v) noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        if (!STRUCPP_FORCED(detail::atomic_load_bool(forced_))) {
            detail::atomic_store_scalar(value_, v);
        }
#else
        set(v);
#endif
    }

    /** Atomic single-bit update on integral globals under STRUCPP_THREADED. */
    void atomic_write_bit(unsigned bit, bool bit_val) noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        if (!STRUCPP_FORCED(detail::atomic_load_bool(forced_))) {
            detail::atomic_write_bit_scalar(value_, bit, bit_val);
        }
#else
        if (!STRUCPP_FORCED(forced_)) {
            using IsInt = std::integral_constant<bool,
                std::is_integral<T>::value && !std::is_same<T, bool>::value>;
            detail::plain_write_bit_impl(value_, bit, bit_val, IsInt{});
        }
#endif
    }

    // =========================================================================
    // Forcing Support
    // =========================================================================

    /**
     * Force the variable to a specific value.
     * While forced, get() returns the forced value and set() is ignored.
     * value_ is left unchanged so retain persists the underlying value and
     * unforce restores it. Readers that must observe the force use get()
     * or read_ptr(), not raw_ptr().
     */
    void force(T v) noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        detail::atomic_store_scalar(forced_value_, v);
        detail::atomic_store_bool(forced_, true);
#else
        forced_value_ = v;
        forced_ = true;
#endif
    }

    /**
     * Remove forcing and return to normal operation.
     */
    void unforce() noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        detail::atomic_store_bool(forced_, false);
#else
        forced_ = false;
#endif
    }

    /**
     * Check if the variable is currently forced.
     */
    bool is_forced() const noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        return detail::atomic_load_bool(forced_);
#else
        return forced_;
#endif
    }

    /**
     * Get the forced value (only valid if is_forced() is true).
     */
    T get_forced_value() const noexcept {
#if defined(STRUCPP_THREADED) && (defined(__GNUC__) || defined(__clang__))
        return detail::atomic_load_scalar(forced_value_);
#else
        return forced_value_;
#endif
    }

    // =========================================================================
    // Raw Pointer Access (for Located Variables)
    // =========================================================================

    /**
     * Get a pointer to the underlying raw storage.
     * Used by the runtime to bind located variables to I/O image tables.
     * Plugins and drivers read/write through this pointer.
     *
     * For inputs: drivers write to this pointer, get() returns forced value when forced.
     * For outputs: this stays the underlying value. A reader that must observe
     * a force uses read_ptr() or get().
     */
    T* raw_ptr() noexcept { return &value_; }

    /**
     * Get a const pointer to the underlying raw storage.
     */
    const T* raw_ptr() const noexcept { return &value_; }

    /**
     * Get a const pointer to the value a READER should see, honouring force.
     *
     * Not the same as raw_ptr(). force() stores the overlay in forced_value_
     * and leaves value_ alone, so raw_ptr() keeps the underlying value while
     * get() reports the force. A located variable is also written through
     * raw_ptr() by the process image; that write does not clear the force.
     *
     * So this is get()'s semantics with get()'s copy removed, which is what an
     * external reader (the debug dispatch's pointer op, and through it OPC-UA)
     * needs to serve a value without copying it. Mirrors IECStringVar::c_str(),
     * which resolves the force the same way.
     */
    const T* read_ptr() const noexcept { return STRUCPP_FORCED(is_forced()) ? &forced_value_ : &value_; }

    // =========================================================================
    // Implicit Conversions
    // =========================================================================

    /** Implicit conversion to underlying type for natural syntax */
    operator T() const noexcept {
        return get();
    }

    /** Assignment from raw value */
    IECVar& operator=(T v) noexcept {
        set(v);
        return *this;
    }

    /** Cross-type assignment: IECVar<SINT_t> → IECVar<INT_t> etc.
     *  Resolves ambiguity when assigning between different IECVar specializations
     *  by providing a direct match (template is preferred over two indirect paths
     *  that each require one user-defined conversion). */
    template<typename U, std::enable_if_t<
        std::is_convertible<U, T>::value && !std::is_same<U, T>::value, int> = 0>
    IECVar& operator=(const IECVar<U>& other) noexcept {
        set(static_cast<T>(other.get()));
        return *this;
    }

    /** Assignment from IEC_Ptr (CODESYS: DWORD_VAR := PT stores address as integer).
     *  WARNING: On 64-bit platforms, assigning to types narrower than pointer width
     *  (e.g., DWORD) truncates the address. Use ULINT, LWORD, or PTR_INT_t for
     *  portable pointer-to-integer storage. */
    template<typename U, typename V = T, std::enable_if_t<std::is_integral<V>::value, int> = 0>
    IECVar& operator=(const IEC_Ptr<U>& ptr) noexcept {
        set(static_cast<T>(ptr.to_addr()));
        return *this;
    }

    /** Assignment from a raw pointer — stores the address as an integer.
     *  Used by the ADR(x) lowering `_TMP : __XWORD := &(x)`. Integral targets
     *  only; routed through uintptr_t so it is pointer-width-correct per
     *  target (no truncation when T is __XWORD/XWORD_t). */
    template<typename U, typename V = T, std::enable_if_t<std::is_integral<V>::value, int> = 0>
    IECVar& operator=(U* p) noexcept {
        set(static_cast<T>(reinterpret_cast<std::uintptr_t>(p)));
        return *this;
    }

    // =========================================================================
    // Container Access Forwarding (for array/struct types)
    // =========================================================================

    /** Forward operator-> to underlying type (struct/FB member access) */
    template<typename U = T, std::enable_if_t<std::is_class<U>::value, int> = 0>
    T* operator->() noexcept { return &value_; }

    template<typename U = T, std::enable_if_t<std::is_class<U>::value, int> = 0>
    const T* operator->() const noexcept { return &value_; }

    /** Forward operator[] to underlying type (1D array access) */
    template<typename Index>
    auto operator[](Index i) noexcept -> decltype(std::declval<T&>()[i]) {
        return value_[i];
    }

    template<typename Index>
    auto operator[](Index i) const noexcept -> decltype(std::declval<const T&>()[i]) {
        return value_[i];
    }

    /** Forward operator() to underlying type (2D+ array access) */
    template<typename... Args>
    auto operator()(Args... args) noexcept -> decltype(std::declval<T&>()(args...)) {
        return value_(args...);
    }

    template<typename... Args>
    auto operator()(Args... args) const noexcept -> decltype(std::declval<const T&>()(args...)) {
        return value_(args...);
    }

    // =========================================================================
    // Arithmetic Operators
    // =========================================================================

    IECVar& operator+=(T v) noexcept {
        set(get() + v);
        return *this;
    }

    IECVar& operator-=(T v) noexcept {
        set(get() - v);
        return *this;
    }

    IECVar& operator*=(T v) noexcept {
        set(get() * v);
        return *this;
    }

    IECVar& operator/=(T v);

    IECVar& operator%=(T v);

    // Prefix increment
    IECVar& operator++() noexcept {
        set(get() + 1);
        return *this;
    }

    // Postfix increment
    IECVar operator++(int) noexcept {
        IECVar tmp = *this;
        ++(*this);
        return tmp;
    }

    // Prefix decrement
    IECVar& operator--() noexcept {
        set(get() - 1);
        return *this;
    }

    // Postfix decrement
    IECVar operator--(int) noexcept {
        IECVar tmp = *this;
        --(*this);
        return tmp;
    }

    // =========================================================================
    // Bitwise Operators (for bit string types)
    // =========================================================================

    IECVar& operator&=(T v) noexcept {
        set(get() & v);
        return *this;
    }

    IECVar& operator|=(T v) noexcept {
        set(get() | v);
        return *this;
    }

    IECVar& operator^=(T v) noexcept {
        set(get() ^ v);
        return *this;
    }

private:
    T value_;           ///< The actual value
    bool forced_;       ///< Whether forcing is active
    T forced_value_;    ///< The forced value (when forced_ is true)
};

// Traits for unwrapping IEC scalar wrappers (specialized for IECVar here,
// and for IEC_REFERENCE_TO / IEC_SUBRANGE in their headers).
template<typename T, typename Enable = void>
struct iec_arith_traits {
    static constexpr bool is_wrapped = false;
};

namespace detail {

template<typename T, bool Nested = iec_arith_traits<typename std::decay<T>::type>::is_wrapped>
struct iec_var_unwrap_value {
    using type = T;
    static constexpr T get(const T& v) noexcept { return v; }
};

template<typename T>
struct iec_var_unwrap_value<T, true> {
    using type = typename iec_arith_traits<typename std::decay<T>::type>::value_type;
    static type get(const T& v) {
        return iec_arith_traits<typename std::decay<T>::type>::get(v);
    }
};

}  // namespace detail

template<typename T>
struct iec_arith_traits<IECVar<T>> {
    static constexpr bool is_wrapped = true;
    using value_type = typename detail::iec_var_unwrap_value<T>::type;
    static value_type get(const IECVar<T>& v) {
        return detail::iec_var_unwrap_value<T>::get(v.get());
    }
};

namespace detail {

template<typename T, bool Wrapped = iec_arith_traits<typename std::decay<T>::type>::is_wrapped>
struct iec_unwrapped_type {
    using type = typename std::decay<T>::type;
};

template<typename T>
struct iec_unwrapped_type<T, true> {
    using type = typename iec_arith_traits<typename std::decay<T>::type>::value_type;
};

template<typename T>
constexpr inline const T& iec_unwrap_val(const T& v, std::false_type) noexcept {
    return v;
}

template<typename T>
inline typename iec_arith_traits<typename std::decay<T>::type>::value_type iec_unwrap_val(
    const T& v, std::true_type) {
    return iec_arith_traits<typename std::decay<T>::type>::get(v);
}

template<typename A, typename B>
struct iec_any_wrapped : std::integral_constant<bool,
    iec_arith_traits<typename std::decay<A>::type>::is_wrapped ||
    iec_arith_traits<typename std::decay<B>::type>::is_wrapped> {};

template<typename T>
struct iec_is_arith_arg : std::integral_constant<bool,
    std::is_arithmetic<typename iec_unwrapped_type<T>::type>::value> {};

template<typename T>
struct iec_is_int_arg : std::integral_constant<bool,
    std::is_integral<typename iec_unwrapped_type<T>::type>::value> {};

template<typename A, typename B>
struct iec_arith_common {
    using raw_a = typename iec_unwrapped_type<A>::type;
    using raw_b = typename iec_unwrapped_type<B>::type;
    using c0 = typename std::common_type<raw_a, raw_b>::type;
    using type = typename std::conditional<std::is_same<c0, bool>::value, int, c0>::type;
};

}  // namespace detail

template<typename A, typename B,
    std::enable_if_t<detail::iec_is_arith_arg<A>::value && detail::iec_is_arith_arg<B>::value &&
                     !detail::iec_any_wrapped<A, B>::value, int> = 0>
constexpr inline typename detail::iec_arith_common<A, B>::type iec_div(const A& a, const B& b) {
    using Common = typename detail::iec_arith_common<A, B>::type;
    return detail::iec_checked_div_val(
        static_cast<Common>(a), static_cast<Common>(b),
        std::integral_constant<bool, std::is_integral<Common>::value>{},
        std::integral_constant<bool, std::is_signed<Common>::value>{});
}

template<typename A, typename B,
    std::enable_if_t<detail::iec_is_arith_arg<A>::value && detail::iec_is_arith_arg<B>::value &&
                     detail::iec_any_wrapped<A, B>::value, int> = 0>
inline IECVar<typename detail::iec_arith_common<A, B>::type> iec_div(const A& a, const B& b) {
    using Common = typename detail::iec_arith_common<A, B>::type;
    const Common lhs = static_cast<Common>(detail::iec_unwrap_val(
        a, std::integral_constant<bool, iec_arith_traits<typename std::decay<A>::type>::is_wrapped>{}));
    const Common rhs = static_cast<Common>(detail::iec_unwrap_val(
        b, std::integral_constant<bool, iec_arith_traits<typename std::decay<B>::type>::is_wrapped>{}));
    return IECVar<Common>(detail::iec_checked_div_val(
        lhs, rhs,
        std::integral_constant<bool, std::is_integral<Common>::value>{},
        std::integral_constant<bool, std::is_signed<Common>::value>{}));
}

template<typename A, typename B,
    std::enable_if_t<!(detail::iec_is_arith_arg<A>::value && detail::iec_is_arith_arg<B>::value), int> = 0>
inline auto iec_div(const A& a, const B& b) -> decltype(a / b) {
    return a / b;
}

template<typename A, typename B,
    std::enable_if_t<detail::iec_is_int_arg<A>::value && detail::iec_is_int_arg<B>::value &&
                     !detail::iec_any_wrapped<A, B>::value, int> = 0>
constexpr inline typename detail::iec_arith_common<A, B>::type iec_mod(const A& a, const B& b) {
    using Common = typename detail::iec_arith_common<A, B>::type;
    return detail::iec_checked_mod_val(
        static_cast<Common>(a), static_cast<Common>(b),
        std::integral_constant<bool, std::is_signed<Common>::value>{});
}

template<typename A, typename B,
    std::enable_if_t<detail::iec_is_int_arg<A>::value && detail::iec_is_int_arg<B>::value &&
                     detail::iec_any_wrapped<A, B>::value, int> = 0>
inline IECVar<typename detail::iec_arith_common<A, B>::type> iec_mod(const A& a, const B& b) {
    using Common = typename detail::iec_arith_common<A, B>::type;
    const Common lhs = static_cast<Common>(detail::iec_unwrap_val(
        a, std::integral_constant<bool, iec_arith_traits<typename std::decay<A>::type>::is_wrapped>{}));
    const Common rhs = static_cast<Common>(detail::iec_unwrap_val(
        b, std::integral_constant<bool, iec_arith_traits<typename std::decay<B>::type>::is_wrapped>{}));
    return IECVar<Common>(detail::iec_checked_mod_val(
        lhs, rhs,
        std::integral_constant<bool, std::is_signed<Common>::value>{}));
}

template<typename A, typename B,
    std::enable_if_t<!(detail::iec_is_int_arg<A>::value && detail::iec_is_int_arg<B>::value), int> = 0>
inline auto iec_mod(const A& a, const B& b) -> decltype(a % b) {
    return a % b;
}

template<typename T>
inline IECVar<T>& IECVar<T>::operator/=(T v) {
    set(static_cast<T>(iec_div(get(), v)));
    return *this;
}

template<typename T>
inline IECVar<T>& IECVar<T>::operator%=(T v) {
    set(static_cast<T>(iec_mod(get(), v)));
    return *this;
}

// =============================================================================
// Binary Operators
// =============================================================================

template<typename T>
inline IECVar<T> operator+(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return IECVar<T>(a.get() + b.get());
}

template<typename T>
inline IECVar<T> operator-(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return IECVar<T>(a.get() - b.get());
}

template<typename T>
inline IECVar<T> operator*(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return IECVar<T>(a.get() * b.get());
}

template<typename T>
inline IECVar<T> operator/(const IECVar<T>& a, const IECVar<T>& b) {
    return IECVar<T>(static_cast<T>(iec_div(a.get(), b.get())));
}

template<typename T, typename = std::enable_if_t<std::is_integral<T>::value>>
inline IECVar<T> operator%(const IECVar<T>& a, const IECVar<T>& b) {
    return IECVar<T>(static_cast<T>(iec_mod(a.get(), b.get())));
}

// Mixed-type arithmetic operators (IECVar<T> op T) and (T op IECVar<T>)
template<typename T> inline IECVar<T> operator+(const IECVar<T>& a, T b) noexcept { return IECVar<T>(a.get() + b); }
template<typename T> inline IECVar<T> operator+(T a, const IECVar<T>& b) noexcept { return IECVar<T>(a + b.get()); }
template<typename T> inline IECVar<T> operator-(const IECVar<T>& a, T b) noexcept { return IECVar<T>(a.get() - b); }
template<typename T> inline IECVar<T> operator-(T a, const IECVar<T>& b) noexcept { return IECVar<T>(a - b.get()); }
template<typename T> inline IECVar<T> operator*(const IECVar<T>& a, T b) noexcept { return IECVar<T>(a.get() * b); }
template<typename T> inline IECVar<T> operator*(T a, const IECVar<T>& b) noexcept { return IECVar<T>(a * b.get()); }
template<typename T> inline IECVar<T> operator/(const IECVar<T>& a, T b) { return IECVar<T>(static_cast<T>(iec_div(a.get(), b))); }
template<typename T> inline IECVar<T> operator/(T a, const IECVar<T>& b) { return IECVar<T>(static_cast<T>(iec_div(a, b.get()))); }
template<typename T, typename = std::enable_if_t<std::is_integral<T>::value>> inline IECVar<T> operator%(const IECVar<T>& a, T b) { return IECVar<T>(static_cast<T>(iec_mod(a.get(), b))); }
template<typename T, typename = std::enable_if_t<std::is_integral<T>::value>> inline IECVar<T> operator%(T a, const IECVar<T>& b) { return IECVar<T>(static_cast<T>(iec_mod(a, b.get()))); }

// =============================================================================
// Comparison Operators
// =============================================================================

template<typename T>
inline bool operator==(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return a.get() == b.get();
}

template<typename T>
inline bool operator!=(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return a.get() != b.get();
}

template<typename T>
inline bool operator<(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return a.get() < b.get();
}

template<typename T>
inline bool operator>(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return a.get() > b.get();
}

template<typename T>
inline bool operator<=(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return a.get() <= b.get();
}

template<typename T>
inline bool operator>=(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return a.get() >= b.get();
}

// Mixed-type comparison operators
template<typename T> inline bool operator==(const IECVar<T>& a, T b) noexcept { return a.get() == b; }
template<typename T> inline bool operator==(T a, const IECVar<T>& b) noexcept { return a == b.get(); }
template<typename T> inline bool operator!=(const IECVar<T>& a, T b) noexcept { return a.get() != b; }
template<typename T> inline bool operator!=(T a, const IECVar<T>& b) noexcept { return a != b.get(); }
template<typename T> inline bool operator<(const IECVar<T>& a, T b) noexcept { return a.get() < b; }
template<typename T> inline bool operator<(T a, const IECVar<T>& b) noexcept { return a < b.get(); }
template<typename T> inline bool operator>(const IECVar<T>& a, T b) noexcept { return a.get() > b; }
template<typename T> inline bool operator>(T a, const IECVar<T>& b) noexcept { return a > b.get(); }
template<typename T> inline bool operator<=(const IECVar<T>& a, T b) noexcept { return a.get() <= b; }
template<typename T> inline bool operator<=(T a, const IECVar<T>& b) noexcept { return a <= b.get(); }
template<typename T> inline bool operator>=(const IECVar<T>& a, T b) noexcept { return a.get() >= b; }
template<typename T> inline bool operator>=(T a, const IECVar<T>& b) noexcept { return a >= b.get(); }

// =============================================================================
// Bitwise Operators
// =============================================================================

template<typename T>
inline IECVar<T> operator&(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return IECVar<T>(a.get() & b.get());
}

template<typename T>
inline IECVar<T> operator|(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return IECVar<T>(a.get() | b.get());
}

template<typename T>
inline IECVar<T> operator^(const IECVar<T>& a, const IECVar<T>& b) noexcept {
    return IECVar<T>(a.get() ^ b.get());
}

// Mixed-type bitwise operators
template<typename T> inline IECVar<T> operator&(const IECVar<T>& a, T b) noexcept { return IECVar<T>(a.get() & b); }
template<typename T> inline IECVar<T> operator&(T a, const IECVar<T>& b) noexcept { return IECVar<T>(a & b.get()); }
template<typename T> inline IECVar<T> operator|(const IECVar<T>& a, T b) noexcept { return IECVar<T>(a.get() | b); }
template<typename T> inline IECVar<T> operator|(T a, const IECVar<T>& b) noexcept { return IECVar<T>(a | b.get()); }
template<typename T> inline IECVar<T> operator^(const IECVar<T>& a, T b) noexcept { return IECVar<T>(a.get() ^ b); }
template<typename T> inline IECVar<T> operator^(T a, const IECVar<T>& b) noexcept { return IECVar<T>(a ^ b.get()); }

template<typename T>
inline IECVar<T> operator~(const IECVar<T>& a) noexcept {
    return IECVar<T>(~a.get());
}

// =============================================================================
// IEC Type Aliases with Forcing Support
// =============================================================================

// Boolean
using IEC_BOOL = IECVar<BOOL_t>;

// Bit strings
using IEC_BYTE = IECVar<BYTE_t>;
using IEC_WORD = IECVar<WORD_t>;
using IEC_DWORD = IECVar<DWORD_t>;
using IEC_LWORD = IECVar<LWORD_t>;
// CODESYS __XWORD — pointer-width unsigned (see XWORD_t in iec_types.hpp).
using IEC_XWORD = IECVar<XWORD_t>;

// Signed integers
using IEC_SINT = IECVar<SINT_t>;
using IEC_INT = IECVar<INT_t>;
using IEC_DINT = IECVar<DINT_t>;
using IEC_LINT = IECVar<LINT_t>;

// Unsigned integers
using IEC_USINT = IECVar<USINT_t>;
using IEC_UINT = IECVar<UINT_t>;
using IEC_UDINT = IECVar<UDINT_t>;
using IEC_ULINT = IECVar<ULINT_t>;

// Real numbers
using IEC_REAL = IECVar<REAL_t>;
using IEC_LREAL = IECVar<LREAL_t>;

// Time types
using IEC_TIME = IECVar<TIME_t>;
using IEC_DATE = IECVar<DATE_t>;
using IEC_TOD = IECVar<TOD_t>;
using IEC_DT = IECVar<DT_t>;

// IEC v3 Long time types
using IEC_LTIME = IECVar<LTIME_t>;
using IEC_LDATE = IECVar<LDATE_t>;
using IEC_LTOD = IECVar<LTOD_t>;
using IEC_LDT = IECVar<LDT_t>;

// Character types
using IEC_CHAR = IECVar<CHAR_t>;
using IEC_WCHAR = IECVar<WCHAR_t>;

// Aliases for compatibility
using IEC_TIME_OF_DAY = IEC_TOD;
using IEC_DATE_AND_TIME = IEC_DT;
using IEC_LONG_TIME_OF_DAY = IEC_LTOD;
using IEC_LONG_DATE_AND_TIME = IEC_LDT;

} // namespace strucpp
