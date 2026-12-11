// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Runtime - IEC Variable Wrapper Unit Tests
 */

#include <gtest/gtest.h>
#include <cmath>
#include <cstdint>
#include "iec_var.hpp"
#include "iec_traits.hpp"
#include "iec_subrange.hpp"
#include "iec_pointer.hpp"
#include "iec_time.hpp"
#include "iec_std_lib.hpp"

using namespace strucpp;

TEST(IECVarTest, DefaultConstruction) {
    IEC_INT var;
    EXPECT_EQ(var.get(), 0);
    EXPECT_FALSE(var.is_forced());
}

TEST(IECVarTest, ValueConstruction) {
    IEC_INT var(42);
    EXPECT_EQ(var.get(), 42);
    EXPECT_FALSE(var.is_forced());
}

TEST(IECVarTest, SetAndGet) {
    IEC_INT var;
    var.set(100);
    EXPECT_EQ(var.get(), 100);
    
    var = 200;
    EXPECT_EQ(var.get(), 200);
}

TEST(IECVarTest, ImplicitConversion) {
    IEC_INT var(42);
    INT_t value = var;
    EXPECT_EQ(value, 42);
}

TEST(IECVarTest, Forcing) {
    IEC_INT var(10);
    EXPECT_EQ(var.get(), 10);
    EXPECT_FALSE(var.is_forced());
    
    var.force(99);
    EXPECT_TRUE(var.is_forced());
    EXPECT_EQ(var.get(), 99);
    EXPECT_EQ(var.get_underlying(), 10);
    EXPECT_EQ(var.get_forced_value(), 99);
    
    var.set(20);
    EXPECT_EQ(var.get(), 99);
    EXPECT_EQ(var.get_underlying(), 10);
    
    var.unforce();
    EXPECT_FALSE(var.is_forced());
    EXPECT_EQ(var.get(), 20);
}

TEST(IECVarTest, ArithmeticOperators) {
    IEC_INT a(10);
    IEC_INT b(3);
    
    EXPECT_EQ(a + b, 13);
    EXPECT_EQ(a - b, 7);
    EXPECT_EQ(a * b, 30);
    EXPECT_EQ(a / b, 3);
    EXPECT_EQ(a % b, 1);
}

TEST(IECVarTest, CompoundAssignment) {
    IEC_INT var(10);
    
    var += 5;
    EXPECT_EQ(var.get(), 15);
    
    var -= 3;
    EXPECT_EQ(var.get(), 12);
    
    var *= 2;
    EXPECT_EQ(var.get(), 24);
    
    var /= 4;
    EXPECT_EQ(var.get(), 6);
    
    var %= 4;
    EXPECT_EQ(var.get(), 2);
}

TEST(IECVarTest, ComparisonOperators) {
    IEC_INT a(10);
    IEC_INT b(20);
    IEC_INT c(10);
    
    EXPECT_TRUE(a == c);
    EXPECT_TRUE(a != b);
    EXPECT_TRUE(a < b);
    EXPECT_TRUE(a <= b);
    EXPECT_TRUE(a <= c);
    EXPECT_TRUE(b > a);
    EXPECT_TRUE(b >= a);
    EXPECT_TRUE(a >= c);
}

TEST(IECVarTest, BitwiseOperators) {
    IEC_BYTE a(0b11110000);
    IEC_BYTE b(0b10101010);
    
    EXPECT_EQ((a & b).get(), 0b10100000);
    EXPECT_EQ((a | b).get(), 0b11111010);
    EXPECT_EQ((a ^ b).get(), 0b01011010);
    EXPECT_EQ((~a).get(), static_cast<BYTE_t>(0b00001111));
}

TEST(IECVarTest, BitwiseCompoundAssignment) {
    IEC_BYTE var(0b11110000);
    
    var &= 0b10101010;
    EXPECT_EQ(var.get(), 0b10100000);
    
    var |= 0b00001111;
    EXPECT_EQ(var.get(), 0b10101111);
    
    var ^= 0b11111111;
    EXPECT_EQ(var.get(), 0b01010000);
}

TEST(IECVarTest, UnaryOperators) {
    IEC_INT var(10);
    EXPECT_EQ(+var, 10);
    EXPECT_EQ(-var, -10);
    
    IEC_BOOL boolVar(true);
    EXPECT_FALSE(!boolVar);
    
    IEC_BOOL boolVar2(false);
    EXPECT_TRUE(!boolVar2);
}

TEST(IECVarTest, IncrementDecrement) {
    IEC_INT var(10);
    
    EXPECT_EQ(++var, 11);
    EXPECT_EQ(var.get(), 11);
    
    EXPECT_EQ(var++, 11);
    EXPECT_EQ(var.get(), 12);
    
    EXPECT_EQ(--var, 11);
    EXPECT_EQ(var.get(), 11);
    
    EXPECT_EQ(var--, 11);
    EXPECT_EQ(var.get(), 10);
}

TEST(IECVarTest, ForcingWithArithmetic) {
    IEC_INT var(10);
    var.force(50);
    
    var += 5;
    EXPECT_EQ(var.get(), 50);
    EXPECT_EQ(var.get_underlying(), 10);
}

TEST(IECVarTest, RealTypes) {
    IEC_REAL realVar(3.14f);
    EXPECT_FLOAT_EQ(realVar.get(), 3.14f);
    
    realVar *= 2.0f;
    EXPECT_FLOAT_EQ(realVar.get(), 6.28f);
    
    IEC_LREAL lrealVar(3.14159265358979);
    EXPECT_DOUBLE_EQ(lrealVar.get(), 3.14159265358979);
}

TEST(IECVarTest, BoolType) {
    IEC_BOOL boolVar(true);
    EXPECT_TRUE(boolVar.get());
    
    boolVar = false;
    EXPECT_FALSE(boolVar.get());
    
    boolVar.force(true);
    EXPECT_TRUE(boolVar.get());
    
    boolVar = false;
    EXPECT_TRUE(boolVar.get());
}

TEST(IECVarTest, TimeTypes) {
    IEC_TIME timeVar(1000000000LL);
    EXPECT_EQ(timeVar.get(), 1000000000LL);
    
    IEC_LTIME ltimeVar(1000000000000LL);
    EXPECT_EQ(ltimeVar.get(), 1000000000000LL);
}

TEST(IECVarTest, CharTypes) {
    IEC_CHAR charVar('A');
    EXPECT_EQ(charVar.get(), 'A');
    
    IEC_WCHAR wcharVar(u'B');
    EXPECT_EQ(wcharVar.get(), u'B');
}

TEST(IECVarTest, TraitsWithIECVar) {
    EXPECT_TRUE(is_any_int_v<IEC_INT>);
    EXPECT_TRUE(is_any_int_v<IEC_DINT>);
    EXPECT_TRUE(is_any_real_v<IEC_REAL>);
    EXPECT_TRUE(is_any_bit_v<IEC_BYTE>);
    EXPECT_TRUE(is_any_bool_v<IEC_BOOL>);
}

TEST(IECVarTest, CheckedDivisionAndModulo) {
    IEC_DINT a(10);
    IEC_DINT zero(0);
    IEC_UDINT ua(10u);
    IEC_UDINT uzero(0u);
    EXPECT_THROW((void)iec_div(a, zero), std::domain_error);
    EXPECT_THROW((void)iec_div(a, 0), std::domain_error);
    EXPECT_THROW((void)iec_div(ua, uzero), std::domain_error);
    EXPECT_THROW((void)iec_mod(a, zero), std::domain_error);
    EXPECT_THROW((void)iec_mod(ua, uzero), std::domain_error);

    IEC_DINT min_dint(INT32_MIN);
    IEC_DINT neg_one(-1);
    EXPECT_THROW((void)iec_div(min_dint, neg_one), std::overflow_error);
    EXPECT_EQ(iec_mod(min_dint, neg_one), 0);

    IEC_REAL ra(10.0f);
    IEC_REAL rb(2.5f);
    IEC_REAL rzero(0.0f);
    EXPECT_FLOAT_EQ(iec_div(ra, rb), 4.0f);
    EXPECT_TRUE(std::isinf(iec_div(ra, rzero)));
    EXPECT_TRUE(std::isnan(iec_div(rzero, rzero).get()));
    EXPECT_TRUE(std::isinf(iec_div(IEC_REAL(-10.0f), rzero).get()));

    IEC_SINT smin(INT8_MIN);
    IEC_SINT sneg(-1);
    EXPECT_THROW((void)iec_div(smin, sneg), std::overflow_error);
    EXPECT_EQ(iec_mod(smin, sneg), 0);

    IEC_INT imin(INT16_MIN);
    IEC_INT ineg(-1);
    EXPECT_THROW((void)iec_div(imin, ineg), std::overflow_error);
    EXPECT_EQ(iec_mod(imin, ineg), 0);

    IEC_LINT lmin(INT64_MIN);
    IEC_LINT lneg(-1);
    EXPECT_THROW((void)iec_div(lmin, lneg), std::overflow_error);
    EXPECT_EQ(iec_mod(lmin, lneg), 0);

    using PctVal = IEC_SUBRANGE_Value<int16_t, 0, 100>;
    using PctVar = IEC_SUBRANGE_Var<int16_t, 0, 100>;
    PctVal sv(10);
    PctVal sz(0);
    EXPECT_THROW((void)(sv / sz), std::domain_error);
    EXPECT_THROW((void)(sv % sz), std::domain_error);
    EXPECT_THROW((void)iec_div(PctVar(10), 0), std::domain_error);
    EXPECT_THROW((void)iec_mod(PctVar(10), 0), std::domain_error);

    IEC_REFERENCE_TO<INT_t> unbound;
    EXPECT_THROW((void)unbound.get(), NullReferenceException);
    EXPECT_THROW((void)iec_div(unbound, 2), NullReferenceException);
    IEC_INT target(12);
    IEC_REFERENCE_TO<INT_t> bound(target);
    bound /= 3;
    EXPECT_EQ(target.get(), 4);
    EXPECT_THROW(bound /= 0, std::domain_error);

    EXPECT_THROW((void)DIV_TIME(IEC_TIME(NS_PER_S), 0), std::domain_error);
    EXPECT_THROW((void)DIVTIME(IEC_TIME(NS_PER_S), IEC_TIME(0)), std::domain_error);
    EXPECT_THROW((void)DIV_TIME(IEC_TIME(INT64_MIN), -1), std::overflow_error);

    constexpr int cdiv = iec_div(10, 2);
    constexpr int cmod = iec_mod(10, 3);
    EXPECT_EQ(cdiv, 5);
    EXPECT_EQ(cmod, 1);

    EXPECT_EQ(SHL(IEC_DWORD(1u), 32).get(), 0u);
    EXPECT_EQ(SHR(IEC_DWORD(0x80000000u), 32).get(), 0u);
    EXPECT_EQ(TO_INT(IEC_REAL(NAN)).get(), 0);
    EXPECT_EQ(TO_INT(IEC_REAL(INFINITY)).get(), 0);
}
