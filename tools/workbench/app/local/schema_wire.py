"""Copy a JSON Schema into the OpenAI structured-output strict subset, and undo its nullable optionals.

Optional properties are sent as nullable required fields. Keywords outside the subset are removed from the
wire schema; callers still validate locally against the original schema. ``_drop_optional_nulls`` removes the
nulls a model returns for properties that were optional so callers keep the original object shape.
"""

# Structured Outputs subset checked 2026-11-18. minItems/maxItems/minimum stay; composition keywords do not.
_UNSUPPORTED = frozenset({
    'allOf', 'not', 'dependentRequired', 'dependentSchemas', 'if', 'then', 'else', 'oneOf', 'patternProperties',
    'propertyNames', 'unevaluatedProperties', 'unevaluatedItems', 'uniqueItems', 'contains', 'minContains',
    'maxContains', 'prefixItems', '$ref', '$defs', '$schema', '$id', '$comment', '$anchor', '$dynamicRef',
    'definitions', 'default', 'examples', 'example', 'deprecated', 'readOnly', 'writeOnly', 'contentMediaType',
    'contentEncoding',
})


def _object_schema(schema):
    kind = schema.get('type')
    properties = schema.get('properties')
    if kind == 'object':
        return True
    if isinstance(kind, list) and 'object' in kind and isinstance(properties, dict):
        return True
    return 'type' not in schema and isinstance(properties, dict)


def wire_schema(schema):
    """Copy schema into the OpenAI strict subset. Never mutates the input."""
    if isinstance(schema, list):
        return [wire_schema(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    cleaned = {}
    for key, value in schema.items():
        if key in _UNSUPPORTED:
            continue
        cleaned[key] = wire_schema(value)
    if _object_schema(cleaned):
        return _close_object(cleaned)
    return cleaned


def _close_object(schema):
    properties = schema.get('properties')
    if not isinstance(properties, dict):
        schema['additionalProperties'] = False
        return schema
    required = schema.get('required') if isinstance(schema.get('required'), list) else []
    closed = {}
    for name, prop in properties.items():
        closed[name] = prop if name in required else _with_null(prop)
    schema['properties'] = closed
    schema['required'] = list(closed)
    schema['additionalProperties'] = False
    return schema


def _allows_null(prop):
    kind = prop.get('type')
    if kind == 'null' or (isinstance(kind, list) and 'null' in kind):
        return True
    options = prop.get('anyOf')
    if not isinstance(options, list):
        return False
    return any(isinstance(item, dict) and item.get('type') == 'null' for item in options)


def _with_null(prop):
    if not isinstance(prop, dict):
        return {'anyOf': [prop, {'type': 'null'}]}
    if _allows_null(prop):
        return prop
    if 'anyOf' in prop:
        return {**prop, 'anyOf': [*prop['anyOf'], {'type': 'null'}]}
    return _null_type(prop)


def _null_type(prop):
    copied = dict(prop)
    kind = copied.get('type')
    if isinstance(kind, str):
        copied['type'] = [kind, 'null']
    elif isinstance(kind, list):
        copied['type'] = [*kind, 'null']
    else:
        return {'anyOf': [copied, {'type': 'null'}]}
    if isinstance(copied.get('enum'), list) and None not in copied['enum']:
        copied['enum'] = [*copied['enum'], None]
    return copied


def _drop_child(item, schema):
    if isinstance(item, dict):
        return _drop_optional_nulls(item, schema if isinstance(schema, dict) else {})
    if isinstance(item, list) and isinstance(schema, dict):
        return [_drop_child(part, schema.get('items')) for part in item]
    return item


def _drop_optional_nulls(value, schema):
    if not isinstance(value, dict) or not isinstance(schema, dict) or 'anyOf' in schema:
        return value
    properties = schema.get('properties')
    if not isinstance(properties, dict):
        return value
    required = schema.get('required') if isinstance(schema.get('required'), list) else []
    cleaned = {}
    for key, item in value.items():
        if key not in required and item is None and key in properties:
            continue
        cleaned[key] = _drop_child(item, properties.get(key))
    return cleaned
