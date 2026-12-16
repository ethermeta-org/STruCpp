// ============================================================================
// WARNING: KEEP THIS HEADER C++14-CLEAN (see iec_var.hpp for the full rationale).
// ----------------------------------------------------------------------------
// This header is included by strucpp's emitted code, which on some Arduino cores
// (mbed-based: Nano RP2040/33 BLE, Opta, GIGA, Portenta, Edge) is compiled under
// `-std=gnu++14`. Do NOT use C++17/20 features unguarded (no `if constexpr`, no
// `std::trait_v`, no inline variables, no <optional>/<variant>/<string_view>).
// `auto` return-type deduction and C++14 generic lambdas (`[&](auto* __glk)`)
// are C++14 and OK.
// ============================================================================

/**
 * @file iec_global.hpp
 * @brief Lock-free shared-global wrapper for VAR_GLOBAL / VAR_EXTERNAL.
 *
 * A CONFIGURATION `VAR_GLOBAL` and a non-CONSTANT top-level `VAR_GLOBAL` are
 * each emitted as one file-scope `GlobalVar<V>` — the canonical storage
 * (`value`, the real IEC type, e.g. `IEC_BOOL` or a function-block / struct
 * type). A PROGRAM's `VAR_EXTERNAL` reference to a configuration global is a
 * plain `GlobalVar<V>*` pointing at that single canonical object; other bodies
 * reach the object itself.
 *
 *   - NON-THREADED (baremetal / single task): accesses go straight to `value`.
 *     Zero overhead.
 *
 *   - STRUCPP_THREADED (real-time multi-task runtime): strictly lock-free (zero
 *     mutexes, zero priority inversion, zero RT blocking):
 *       * Scalar `IECVar<T>` (`sizeof(T) <= 8`, trivially copyable): `read()`
 *         and `write()` route through `IECVar::atomic_get()` / `atomic_set()`
 *         using width-matched bit-cast atomic loads/stores on `value_` and
 *         `forced_value_` with release/acquire ordering on `forced_`.
 *       * Composite types (STRUCT / ARRAY / FB): `with_lock()` is a zero-cost
 *         lock-free passthrough `f(&value)` matching TwinCAT 3 / CODESYS
 *         semantics; use `UC_TripleBuf` / `UC_SpscRing` when multi-field
 *         cross-task snapshot consistency is required.
 *
 * read() returns the real IEC value type — `V` itself, i.e. `IECVar<T>`, NOT the
 * underlying `T`, preserving template argument deduction for mixed global/local
 * expressions such as `ADD(aGlobal, aLocal)`.
 */
#ifndef STRUCPP_IEC_GLOBAL_HPP
#define STRUCPP_IEC_GLOBAL_HPP

#include "iec_var.hpp"
#include <type_traits>

namespace strucpp {

namespace detail {

template <typename V>
struct is_iec_var : std::false_type {};

template <typename T>
struct is_iec_var<IECVar<T>> : std::true_type {};

}  // namespace detail

template <typename V>
class GlobalVar {
   public:
    /** Canonical storage — the real IEC value/instance. Public so the located
     *  binding and debug exports can reach it (e.g. `g.value.raw_ptr()`), and so
     *  with_lock() can hand out a pointer to it. */
    V value;

    GlobalVar() = default;
    /** Forward an initial value to the underlying IEC type. */
    template <typename T>
    explicit GlobalVar(T init) : value(init) {}

    // Non-copyable / non-movable: a canonical global is a fixed configuration
    // singleton that nothing copies.
    GlobalVar(const GlobalVar&) = delete;
    GlobalVar& operator=(const GlobalVar&) = delete;

    /** Scalar read: returns the real IEC value type (forcing-aware, lock-free
     *  atomic for scalar IECVar<T> under STRUCPP_THREADED), deduction-friendly. */
    V read() const {
        return read_impl(detail::is_iec_var<V>{});
    }

    /** Scalar write (forcing-aware, lock-free atomic under STRUCPP_THREADED). */
    template <typename T>
    void write(T v) {
        write_impl(v, detail::is_iec_var<V>{});
    }

    /** Lock-free direct access to the canonical for field / array-element
     *  reads-writes and function-block calls (zero-cost passthrough). */
    template <typename F>
    auto with_lock(F&& f) -> decltype(f(static_cast<V*>(nullptr))) {
        return f(&value);
    }

   private:
    V read_impl(std::true_type /*is_iec_var*/) const {
        return V(value.atomic_get());
    }

    V read_impl(std::false_type /*is_iec_var*/) const {
        return value;
    }

    template <typename T>
    void write_impl(T v, std::true_type /*is_iec_var*/) {
        value.atomic_set(v);
    }

    template <typename T>
    void write_impl(T v, std::false_type /*is_iec_var*/) {
        value.set(v);
    }
};

}  // namespace strucpp

#endif  // STRUCPP_IEC_GLOBAL_HPP
