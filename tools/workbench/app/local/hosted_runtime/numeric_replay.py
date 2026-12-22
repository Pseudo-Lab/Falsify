"""Replay numeric claims using a closed arithmetic grammar."""
import ast
import json
import math
import operator

_BINARY = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
           ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod, ast.Pow: operator.pow}
_UNARY = {ast.UAdd: operator.pos, ast.USub: operator.neg}

class _Invalid(ValueError):
    pass

def _require(condition, reason):
    if not condition:
        raise _Invalid(reason)

def _is_num(x):
    return type(x) in (int, float) and math.isfinite(x)

def _comb(n, k):
    _require(type(n) is type(k) is int and 0 <= k <= n <= 2000, 'invalid comb arguments')
    return math.comb(n, k)

def _round(x, ndigits=None):
    _require(ndigits is None or type(ndigits) is int and -12 <= ndigits <= 12, 'invalid round precision')
    return round(x, ndigits)

SAFE_FUNCS = dict(abs=abs, round=_round, min=min, max=max, comb=_comb, sqrt=math.sqrt, log=math.log,
                  log10=math.log10, log2=math.log2, exp=math.exp, sin=math.sin, cos=math.cos, tan=math.tan,
                  erf=math.erf, erfc=math.erfc, lgamma=math.lgamma, floor=math.floor, ceil=math.ceil)

def _depth(node):
    return 1 + max(map(_depth, ast.iter_child_nodes(node)), default=0)

def _evaluate(node, variables):
    match node:
        case ast.Constant(value=value):
            _require(type(value) in (int, float), 'expected numeric constant')
        case ast.Name(id=name) if name in variables:
            value = variables[name]
        case ast.UnaryOp(op=op, operand=x) if type(op) in _UNARY:
            value = _UNARY[type(op)](_evaluate(x, variables))
        case ast.BinOp(left=x, op=op, right=y) if type(op) in _BINARY:
            lhs, rhs = _evaluate(x, variables), _evaluate(y, variables)
            _require(type(op) is not ast.Pow or abs(rhs) <= 100, 'exponent out of range')
            value = _BINARY[type(op)](lhs, rhs)
        case ast.Call(func=ast.Name(id=name), args=args, keywords=[]) if name in SAFE_FUNCS:
            value = SAFE_FUNCS[name](*(_evaluate(arg, variables) for arg in args))
        case _:
            raise _Invalid('unsupported expression')
    if isinstance(value, complex):
        raise ValueError('non-real result')
    if not _is_num(value) or abs(value) > 1e150:
        raise OverflowError('numeric limit exceeded')
    return value

def eval_safe_expr(expr, variables):
    _require(isinstance(expr, str) and 0 < len(expr) <= 300, 'invalid expression length')
    _require(isinstance(variables, dict) and len(variables) <= 24, 'invalid variables')
    for key, value in variables.items():
        _require(isinstance(key, str) and key.isidentifier() and _is_num(value), 'invalid variable')
    try:
        tree = ast.parse(expr, mode='eval')
    except SyntaxError as error:
        raise _Invalid('invalid syntax') from error
    _require(len(list(ast.walk(tree))) <= 80 and _depth(tree) <= 12, 'expression too complex')
    return _evaluate(tree.body, variables)

def _reject_nonfinite(token):
    raise _Invalid('non-finite JSON number')

def _decimals(value, default):
    if value is None:
        return default
    _require(type(value) is int and 0 <= value <= 8, 'invalid decimal precision')
    return value

def _compare(spec):
    reported, absolute = spec.get('reported'), spec.get('absTol')
    absolute = 0.0 if absolute is None else absolute
    _require(_is_num(reported) and _is_num(absolute) and absolute >= 0, 'invalid report or tolerance')
    rd = _decimals(spec.get('reportedDecimals'), 2)
    rounding = 0.5 * 10**-rd
    if spec['op'] == 'expr':
        raw = spec.get('varsJson')
        _require(raw is None or isinstance(raw, str), 'invalid varsJson')
        variables = {} if raw is None else json.loads(raw, parse_constant=_reject_nonfinite)
        computed = eval_safe_expr(spec.get('expr'), variables)
    else:
        values = spec.get('values')
        _require(isinstance(values, list) and 1 <= len(values) <= 200 and all(map(_is_num, values)), 'invalid values')
        precision = _decimals(spec.get('inputDecimals'), rd)
        rounding += 0.5 * len(values) * 10**-precision
        computed = math.fsum(values)
    tol = max(rounding + 1e-9, absolute)
    note = f'computed {computed:.12g}, reported {reported:.12g}, tolerance {tol:.6g}'
    return dict(ok=True, computed=computed, reported=reported, discrepancy=abs(computed - reported) > tol, note=note)

def _matrix(dims):
    _require(isinstance(dims, list) and 2 <= len(dims) <= 16, 'invalid matrix count')
    for row in dims:
        _require(isinstance(row, list) and len(row) == 2 and
                 all(type(d) is int and 1 <= d <= 10**9 for d in row), 'invalid dimensions')
    valid = all(a[1] == b[0] for a, b in zip(dims, dims[1:]))
    return dict(ok=True, computed=valid, reported=True, discrepancy=not valid, note=f'Matrix chain valid: {valid}')

def run_numeric_check(spec):
    try:
        _require(isinstance(spec, dict) and spec.get('op') in ('expr', 'sum', 'matrix_dim'), 'invalid operation')
        return _matrix(spec.get('dims')) if spec['op'] == 'matrix_dim' else _compare(spec)
    except (_Invalid, json.JSONDecodeError, TypeError, RecursionError) as error:
        return dict(ok=False, error='invalid_spec', reason=str(error))
    except OverflowError as error:
        return dict(ok=False, error='overflow', reason=str(error))
    except (ValueError, ZeroDivisionError) as error:
        return dict(ok=False, error='math_domain', reason=str(error))
