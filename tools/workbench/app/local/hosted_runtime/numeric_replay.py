"""Replay numeric claims using a closed arithmetic grammar."""
import ast
import json
import math
import operator
from decimal import Decimal, InvalidOperation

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

# Calls that make a float literal a formula constant (0.5*erfc(z)) rather than a rounded reported input.
_TRANSCENDENTAL = {'log', 'log10', 'log2', 'exp', 'sin', 'cos', 'tan', 'erf', 'erfc', 'lgamma'}

def _depth(node):
    return 1 + max(map(_depth, ast.iter_child_nodes(node)), default=0)

def _checked(value):
    if isinstance(value, complex):
        raise ValueError('non-real result')
    if not _is_num(value) or abs(value) > 1e150:
        raise OverflowError('numeric limit exceeded')
    return value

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
    return _checked(value)

def _parse(expr, variables):
    _require(isinstance(expr, str) and 0 < len(expr) <= 300, 'invalid expression length')
    _require(isinstance(variables, dict) and len(variables) <= 24, 'invalid variables')
    for key, value in variables.items():
        _require(isinstance(key, str) and key.isidentifier() and _is_num(value), 'invalid variable')
    try:
        tree = ast.parse(expr, mode='eval')
    except SyntaxError as error:
        raise _Invalid('invalid syntax') from error
    _require(len(list(ast.walk(tree))) <= 80 and _depth(tree) <= 12, 'expression too complex')
    return tree.body

def eval_safe_expr(expr, variables):
    return _evaluate(_parse(expr, variables), variables)

def _out(lo, hi):
    return math.nextafter(lo, -math.inf), math.nextafter(hi, math.inf)

def _hull(values):
    values = list(values)
    return _out(min(values), max(values))

def _divide(a, b):
    if b[0] <= 0 <= b[1]:
        raise ZeroDivisionError('interval division by zero')
    return _hull(x / y for x in a for y in b)

def _power(a, b):
    k = b[0]
    _require(b[0] == b[1] and type(k) is int, 'unsupported_interval_op')
    if k == 0:
        return 1, 1
    crosses = a[0] <= 0 <= a[1]
    if k < 0 and crosses:
        raise ZeroDivisionError('interval power of zero')
    ends = [a[0]**k, a[1]**k]
    return _hull(ends + [0] if crosses and k % 2 == 0 else ends)

def _absolute(a):
    ends = sorted(map(abs, a))
    return (0 if a[0] <= 0 <= a[1] else ends[0]), ends[1]

def _round_ends(a, ndigits=(None, None)):
    _require(ndigits[0] == ndigits[1], 'unsupported_interval_op')
    return _round(a[0], ndigits[0]), _round(a[1], ndigits[0])

def _rising(fn):
    def bound(a, *base):
        _require(not base, 'unsupported_interval_op')
        return _out(fn(a[0]), fn(a[1]))
    return bound

_INTERVAL = {
    ast.UAdd: lambda a: a, ast.USub: lambda a: (-a[1], -a[0]),
    ast.Add: lambda a, b: _out(a[0] + b[0], a[1] + b[1]), ast.Sub: lambda a, b: _out(a[0] - b[1], a[1] - b[0]),
    ast.Mult: lambda a, b: _hull(x * y for x in a for y in b), ast.Div: _divide, ast.Pow: _power,
    'abs': _absolute, 'round': _round_ends,
    'min': lambda *a: tuple(map(min, zip(*a))), 'max': lambda *a: tuple(map(max, zip(*a))),
    'floor': lambda a: (math.floor(a[0]), math.floor(a[1])), 'ceil': lambda a: (math.ceil(a[0]), math.ceil(a[1])),
    'erfc': lambda a: _out(math.erfc(a[1]), math.erfc(a[0])),
    **{name: _rising(SAFE_FUNCS[name]) for name in ('sqrt', 'log', 'log10', 'log2', 'exp', 'erf')}}

def _eval_interval(node, ranges):
    """Bounds of an already validated expression over its input ranges; exact points keep the scalar operations."""
    match node:
        case ast.Constant(value=value):
            return ranges.get(node, (value, value))
        case ast.Name(id=name):
            return ranges[name]
        case ast.UnaryOp(op=op, operand=x):
            key, scalar, parts = type(op), _UNARY[type(op)], [x]
        case ast.BinOp(left=x, op=op, right=y):
            key, scalar, parts = type(op), _BINARY[type(op)], [x, y]
        case ast.Call(func=ast.Name(id=key), args=parts):
            scalar = SAFE_FUNCS[key]
    args = [_eval_interval(part, ranges) for part in parts]
    if all(lo == hi for lo, hi in args):
        value = _checked(scalar(*(lo for lo, _ in args)))
        return value, value
    _require(key in _INTERVAL, 'unsupported_interval_op')
    lo, hi = _INTERVAL[key](*args)
    return _checked(lo), _checked(hi)

def _reject_nonfinite(token):
    raise _Invalid('non-finite JSON number')

def _decimals(value, default):
    if value is None:
        return default
    _require(type(value) is int and 0 <= value <= 8, 'invalid decimal precision')
    return value

def _places(token):
    return max(0, -Decimal(token).as_tuple().exponent)

def _spread(token, places):
    """Every value that rounds to token at this many decimal places."""
    value, half = Decimal(token), Decimal(5).scaleb(-places - 1)
    return _out(float(value - half), float(value + half))

def _int_range(value, places):
    return _spread(value, places) if places else (value, value)

def _input_ranges(expr, tree, raw, places):
    """Rounding range of each variable, or of each float literal in plain arithmetic without variables."""
    tokens = {} if raw is None else json.loads(raw, parse_float=str, parse_int=int, parse_constant=_reject_nonfinite)
    nodes = list(ast.walk(tree))
    if not tokens and not any(isinstance(n, ast.Name) and n.id in _TRANSCENDENTAL for n in nodes):
        literals = {n: ast.get_source_segment(expr, n) for n in nodes
                    if isinstance(n, ast.Constant) and type(n.value) is float}
        return {n: _spread(token, _places(token)) for n, token in literals.items()}
    return {name: _spread(token, _places(token)) if isinstance(token, str) else _int_range(token, places)
            for name, token in tokens.items()}

def _compute_expr(spec, places):
    expr, raw = spec.get('expr'), spec.get('varsJson')
    _require(raw is None or isinstance(raw, str), 'invalid varsJson')
    variables = {} if raw is None else json.loads(raw, parse_constant=_reject_nonfinite)
    tree = _parse(expr, variables)
    computed = _evaluate(tree, variables)
    return computed, *_eval_interval(tree, _input_ranges(expr, tree, raw, places))

def _compute_sum(spec, places):
    values = spec.get('values')
    _require(isinstance(values, list) and 1 <= len(values) <= 200 and all(map(_is_num, values)), 'invalid values')
    if not places and all(type(v) is int for v in values):
        return (sum(values),) * 3
    ranges = [_spread(str(v), _places(str(v)) if places is None else places) if type(v) is float
              else _int_range(v, places) for v in values]
    return math.fsum(values), *_out(math.fsum(lo for lo, _ in ranges), math.fsum(hi for _, hi in ranges))

def _compare(spec):
    reported, absolute = spec.get('reported'), spec.get('absTol')
    _require(_is_num(reported) and (absolute is None or _is_num(absolute) and absolute >= 0),
             'invalid report or tolerance')
    places = _decimals(spec.get('reportedDecimals'), None)
    compute = _compute_expr if spec['op'] == 'expr' else _compute_sum
    computed, lo, hi = compute(spec, _decimals(spec.get('inputDecimals'), None))
    if lo == hi and type(lo) is type(reported) is int and not places:
        discrepancy = lo != reported
    else:
        lo, hi = _out(lo, hi)
        rep_lo, rep_hi = _spread(str(reported), 2 if places is None else places)
        discrepancy = hi < rep_lo or lo > rep_hi
    note = f'computed {computed:.12g}, reported {reported:.12g}, computed range [{lo:.12g}, {hi:.12g}]'
    return dict(ok=True, computed=computed, reported=reported, discrepancy=discrepancy, note=note,
                computedRange=[lo, hi])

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
    except (_Invalid, InvalidOperation, json.JSONDecodeError, TypeError, RecursionError) as error:
        return dict(ok=False, error='invalid_spec', reason=str(error))
    except OverflowError as error:
        return dict(ok=False, error='overflow', reason=str(error))
    except (ValueError, ZeroDivisionError) as error:
        return dict(ok=False, error='math_domain', reason=str(error))
