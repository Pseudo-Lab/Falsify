"""Closed arithmetic, statistical replay and rounding boundaries."""
import json
import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))
from hosted_runtime.numeric_replay import SAFE_FUNCS, eval_safe_expr, run_numeric_check


def expr(formula, reported=0, **fields):
    return run_numeric_check(dict(op='expr', expr=formula, reported=reported, **fields))


class ArithmeticTests(unittest.TestCase):
    def test_grammar_and_function_set(self):
        self.assertEqual(set(SAFE_FUNCS), set(
            'abs round min max sqrt log log10 log2 exp sin cos tan erf erfc comb lgamma floor ceil'.split()))
        self.assertEqual(eval_safe_expr('-(+x // 2) + x % 3 + 2**3', {'x': 7}), 6)
        self.assertEqual(eval_safe_expr('comb(2000,2) + round(1.25,1)', {}), 1999001.2)
        self.assertEqual(eval_safe_expr('round(2.5) + min(ceil(1.1),floor(2.3))', {}), 4)
        self.assertEqual(eval_safe_expr('log2(8)+log10(10)+log(8,2)', {}), 7)
        self.assertEqual(eval_safe_expr('round(1,-12)+round(2,12)+1**-100', {}), 3)

    def test_reject_non_arithmetic(self):
        cases = ['import os', 'x.__class__', 'x[0]', 'x.real()', 'eval(x)', 'open(x)', '__import__(x)',
                 'log(x, base=2)', 'abs(*[1])', '"text"', 'False', '1j', 'None', 'missing', '1 << 2',
                 'x and x', 'x < 2', '(lambda: x)()', 'sum(x for x in [1])', '[x for x in [1]]',
                 'x if x else 0', '1**(50+51)', '2**-101', 'comb(5000, 2)', 'comb(4.0, 2)',
                 'comb(2, True)', 'comb(3, 4)', 'comb(3, -1)', 'round(3,13)', 'round(2,-13)',
                 'round(2,1.0)', 'round(2,True)', 'sqrt()', '', None, 1]
        for case in cases:
            with self.subTest(case=case):
                self.assertEqual(expr(case, varsJson='{"x":1}')['error'], 'invalid_spec')

    def test_expression_and_tree_limits(self):
        # Expression, Call, Name, Load and 76 constants are exactly 80 nodes.
        at_limit = 'max(' + ','.join(['1'] * 76) + ')'
        for good in ['1' + ' ' * 299, '-' * 10 + '1', at_limit]:
            self.assertEqual(eval_safe_expr(good, {}), 1)
        for bad in ['1' + ' ' * 300, '-' * 11 + '1', at_limit[:-1] + ',1)']:
            self.assertEqual(expr(bad)['error'], 'invalid_spec')

    def test_variables(self):
        variables = {f'x{i}': i for i in range(24)}
        self.assertEqual(eval_safe_expr('x23', variables), 23)
        for raw in ('[]', 'null', '', '{', '{"bad-key": 1}', '{"unused": true}', '{"x":"2"}',
                    '{"x":NaN}', '{"x":Infinity}', '{"x":-Infinity}', '{"x":1e999}',
                    json.dumps(dict(variables, extra=1)), {}):
            with self.subTest(raw=raw):
                self.assertEqual(expr('1', varsJson=raw)['error'], 'invalid_spec')
        for bad in ({'x': True}, {'x': math.nan}, {'x': math.inf}, {1: 0}, []):
            with self.assertRaises(ValueError):
                eval_safe_expr('1', bad)

    def test_every_intermediate_is_bounded(self):
        self.assertTrue(expr('1e150')['ok'])
        for case in ('1e100 * 1e100', '1e100*1e100*0', 'min(0,1e151)', 'exp(1000)', 'comb(2000,1000)',
                     '(10**100)**100', '1e999'):
            self.assertEqual(expr(case)['error'], 'overflow', case)
        for case in ('1/0', 'sqrt(-1)', 'log(0)', '(-1)**.5'):
            self.assertEqual(expr(case)['error'], 'math_domain', case)


class ReplayTests(unittest.TestCase):
    def test_statistical_formulas(self):
        cases = [('a/b*100', dict(a=3, b=8), 37.5), ('2*p*r/(p+r)', dict(p=.8, r=.5), .615384615),
                 ('erfc(abs(z)/sqrt(2))', dict(z=-2), .045500264),
                 ('0.5*erfc(z/sqrt(2))', dict(z=-2), .977249868),
                 ('0.5*erfc(-z/sqrt(2))', dict(z=-2), .022750132),
                 ('erfc(sqrt(chi2/2))', dict(chi2=4), .045500264)]
        for formula, variables, expected in cases:
            with self.subTest(formula=formula):
                result = expr(formula, expected, varsJson=json.dumps(variables), reportedDecimals=8)
                self.assertAlmostEqual(result['computed'], expected, places=8)
                self.assertFalse(result['discrepancy'])
                self.assertLessEqual(len(result['note']), 240)

    def test_both_ci_endpoints(self):
        cases = [('max(abs((point - z*se) - ciLo), abs((point + z*se) - ciHi))', 1.5, 2.5),
                 ('max(abs(exp(log(est) - z*se) - ciLo), abs(exp(log(est) + z*se) - ciHi))',
                  2 * math.exp(-.5), 2 * math.exp(.5))]
        for formula, lo, hi in cases:
            for a, b in ((0, 0), (.1, 0), (0, -.1)):
                variables = dict(point=2, est=2, z=2, se=.25, ciLo=lo+a, ciHi=hi+b)
                self.assertEqual(expr(formula, 0.0, varsJson=json.dumps(variables))['discrepancy'], bool(a or b))
        for lo, wrong in (('1.5000', False), ('1.5100', True)):  # the stated precision of se decides what is detectable
            raw = '{"point":2,"z":2,"se":%s,"ciLo":' + lo + ',"ciHi":2.5000}'
            self.assertEqual(expr(cases[0][0], 0.0, varsJson=raw % '0.2500')['discrepancy'], wrong)
            self.assertFalse(expr(cases[0][0], 0.0, varsJson=raw % '0.25')['discrepancy'])

    def test_expr_precision_defaults_and_ignored_absolute_tolerance(self):
        self.assertFalse(expr('1.005', 1, reportedDecimals=None, absTol=None)['discrepancy'])
        self.assertTrue(expr('1.0050000009', 1, reportedDecimals=None, absTol=None)['discrepancy'])
        self.assertTrue(expr('1.005000002', 1)['discrepancy'])
        self.assertFalse(expr('1.5', 1, reportedDecimals=0)['discrepancy'])
        self.assertTrue(expr('1.25', 1, absTol=.25)['discrepancy'])
        self.assertTrue(expr('30.8', 54, absTol=30)['discrepancy'])
        self.assertEqual(expr('1', 1, absTol=-1)['error'], 'invalid_spec')

    def test_inputs_carry_their_stated_precision(self):
        for formula, raw, reported, wrong in [
                ('a/b', '{"a":1.2,"b":0.7}', 1.68, False), ('a/b', '{"a":1.2000,"b":0.7000}', 1.68, True),
                ('0.3+0.3+0.3', None, .99, False), ('0.3+0.3+0.3', '{}', 1.06, True),
                ('0.5*x', '{"x":10}', 5.5, True), ('a-b', '{"a":1.5,"b":1.2}', .4, False)]:
            with self.subTest(formula=formula, raw=raw):
                self.assertEqual(expr(formula, reported, varsJson=raw)['discrepancy'], wrong)
        self.assertTrue(expr('x*3', 31, varsJson='{"x":10}')['discrepancy'])
        self.assertFalse(expr('x*3', 30.1, varsJson='{"x":10}', inputDecimals=1)['discrepancy'])

    def test_exact_integers_never_pass_through_floats(self):
        big = 2**53
        self.assertTrue(expr('2**53+1', big, reportedDecimals=0)['discrepancy'])
        self.assertFalse(expr('2**53+1', big + 1, reportedDecimals=0)['discrepancy'])
        spec = dict(op='sum', values=[big, 1], inputDecimals=0)
        self.assertTrue(run_numeric_check(dict(spec, reported=big))['discrepancy'])
        self.assertFalse(run_numeric_check(dict(spec, reported=big + 1))['discrepancy'])
        counts = list(range(10, 30))
        for reported, wrong in ((390, False), (399, True), (390.0, False), (399.0, True)):
            result = run_numeric_check(dict(op='sum', values=counts, reported=reported))
            self.assertEqual(result['discrepancy'], wrong)

    def test_interval_bounds_contain_every_corner(self):
        raw = '{"x":-0.1,"y":2.5,"z":0.5}'
        corners = [dict(x=x, y=y, z=z) for x in (-.15, -.1, -.05) for y in (2.45, 2.5, 2.55) for z in (.45, .5, .55)]
        for formula in ('x+y-z', '-x*y/z', '+x', 'abs(x)', 'min(x,y)', 'max(x,z)', 'sqrt(y)', 'log(y)', 'log10(y)',
                        'log2(z)', 'exp(x)', 'erf(x)', 'erfc(x)', 'floor(y)', 'ceil(y)', 'round(y)', 'round(y,1)',
                        'x**0', 'x**2', 'x**3', 'y**-2', 'x**-1', 'floor(y)//2', 'y*sin(1)', '(x+z)*2**.5'):
            with self.subTest(formula=formula):
                lo, hi = expr(formula, varsJson=raw)['computedRange']
                for corner in corners:
                    value = eval_safe_expr(formula, corner)
                    self.assertTrue(lo <= value <= hi, (lo, value, hi))
        lo, hi = expr('x**2', varsJson='{"x":0.0}')['computedRange']
        self.assertTrue(-1e-300 < lo <= 0 and .0025 <= hi < .00251)
        self.assertEqual(expr('abs(x)', varsJson='{"x":0.0}')['computedRange'][0], math.nextafter(0, -1))

    def test_uncertain_inputs_reject_unsound_operations(self):
        for formula in ('sin(x)', 'cos(x)', 'tan(x)', 'x//2', 'x%2', 'lgamma(x)', 'log(x,2)', 'x**.5', 'x**2.0', '2**x'):
            result = expr(formula, varsJson='{"x":3.5}')
            self.assertEqual((result['error'], result['reason']), ('invalid_spec', 'unsupported_interval_op'), formula)
            self.assertTrue(expr(formula, varsJson='{"x":3}')['ok'], formula)
        for formula, x, error in (('1/x', '0.0', 'math_domain'), ('x**-2', '0.0', 'math_domain'),
                                  ('sqrt(x)', '0.0', 'math_domain'), ('1/x', '0.04', None), ('x**-2', '-0.1', None),
                                  ('sqrt(x)', '0.1', None), ('log(x)', '0.1', None)):
            self.assertEqual(expr(formula, varsJson='{"x":%s}' % x).get('error'), error, (formula, x))
        self.assertEqual(expr('x', varsJson='{"x":1e-99999999999999999999}')['error'], 'invalid_spec')

    def test_sum_propagates_rounding(self):
        spec = dict(op='sum', values=[.33]*3, reported=1.01)
        self.assertFalse(run_numeric_check(spec)['discrepancy'])
        self.assertTrue(run_numeric_check(dict(spec, inputDecimals=3))['discrepancy'])
        self.assertTrue(run_numeric_check(dict(spec, inputDecimals=3, absTol=.03))['discrepancy'])
        self.assertFalse(run_numeric_check(dict(op='sum', values=[1.2, 2.34], reported=3.58))['discrepancy'])
        self.assertTrue(run_numeric_check(dict(op='sum', values=[1.2, 2.34], reported=3.61))['discrepancy'])
        self.assertTrue(run_numeric_check(dict(spec, reported=1.011))['discrepancy'])
        self.assertEqual(run_numeric_check(dict(spec, values=[1e16, 1, -1e16]))['computed'], 1)
        self.assertTrue(run_numeric_check(dict(spec, values=[1]*200))['ok'])

    def test_reject_invalid_specs(self):
        for spec in (None, [], {}, dict(op='other'), dict(op='expr', expr='1'), dict(op='sum', values=[1])):
            self.assertEqual(run_numeric_check(spec)['error'], 'invalid_spec')
        invalid = dict(reported=[None, False, math.inf, math.nan], absTol=[True, -1, math.nan, math.inf],
                       reportedDecimals=[True, -1, 9, 2.0], inputDecimals=[False, -1, 9, 2.0],
                       values=[[], [0]*201, [True], [None], [math.inf], '1'])
        for key, values in invalid.items():
            for value in values:
                spec = dict(op='sum', reported=1, values=[1])
                spec[key] = value
                self.assertEqual(run_numeric_check(spec)['error'], 'invalid_spec', key)

    def test_matrix_chain(self):
        for dims, valid in (([[1, 2], [2, 3], [3, 10**9]], True), ([[1, 2], [2, 3], [2, 1]], False)):
            result = run_numeric_check(dict(op='matrix_dim', dims=dims))
            self.assertEqual(result['discrepancy'], not valid)
            self.assertIs(result['computed'], valid)
        for dims in ([[1, 1]], [[1, 1]]*17, [[1], [1, 1]], [[1, -2], [2, 3]], [[1, 1], [True, 2]],
                     [[0, 2], [2, 3]], [[1, 2], [2, 10**9+1]], [[1, 2], (2, 3)]):
            self.assertEqual(run_numeric_check(dict(op='matrix_dim', dims=dims))['error'], 'invalid_spec')
