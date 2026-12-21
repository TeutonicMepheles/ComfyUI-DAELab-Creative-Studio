"""Match an older native POST/response pair only during explicit video recovery."""
import json
import re

_CREATE = {
    'comfy-seedance': ('/proxy/byteplus/api/v3/contents/generations/tasks', 'id'),
    'comfy-minimax': ('/proxy/minimax/v2/video_generation', 'task_id'),
}


def _match(file, endpoint, field):
    # Read only the bounded request envelope or short receipt. Never interpret
    # prompt text as a response, or take a destination URL from the log.
    with file.open('rb') as stream:
        lines = stream.read(16384).decode('utf-8', errors='replace').splitlines()
    if (len(lines) < 8 or lines[3:5] != ['Method: POST', 'URL: https://api.comfy.org' + endpoint]
            or not re.fullmatch(r'Operation ID: POST' + endpoint.replace('/', '_') + r'_try\d+_[0-9a-f]{8}', lines[1])):
        return None
    op = lines[1]
    if lines[5] == 'Headers:':
        headers, _ = json.JSONDecoder().raw_decode('\n'.join(lines[6:]))
        return op, 'request', headers.get('Comfy-Job-Id')
    if lines[5] != '' or lines[6].strip('- ') != 'RESPONSE':
        return None
    # Native token refresh issues a new operation only after a definite 401.
    if lines[7] == 'Status Code: 401':
        return op, 'unauthorized', True
    if lines[7] not in ('Status Code: 200', 'Status Code: 201'):
        return op, 'response', None
    body = json.loads('\n'.join(lines[lines.index('Content:', 8) + 1:]))
    return op, 'response', body.get(field)


def legacy_task(temp_root, provider, native_id):
    """No inference from recency, prompt text, a URL, or a single unpaired log."""
    if not temp_root or provider not in _CREATE:
        return None
    directory = temp_root / 'api_logs'
    if not directory.is_dir() or directory.resolve() != directory:
        return None
    endpoint, field = _CREATE[provider]
    pairs = {}
    for file in directory.glob('*_POST_proxy_' + endpoint.split('/')[2] + '_*.log'):
        try:
            if not file.is_file() or file.resolve() != file:
                continue
            item = _match(file, endpoint, field)
            if item:
                op, role, value = item
                pairs.setdefault(op, {}).setdefault(role, []).append(value)
        except (OSError, AttributeError, ValueError, RecursionError):
            continue
    matches = []
    for pair in pairs.values():
        if native_id not in pair.get('request', []):
            continue
        if pair == {'request': [native_id], 'unauthorized': [True]}:
            continue
        if pair['request'] != [native_id] or 'unauthorized' in pair or len(pair.get('response', [])) != 1:
            return None
        value = pair['response'][0]
        if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', value):
            return None
        matches.append(value)
    if len(matches) != 1:
        return None
    remote_id = matches[0]
    if any(remote_id in pair.get('response', []) and pair.get('request') != [native_id]
           for pair in pairs.values()):
        return None
    return remote_id
