"""Grade live or archived BLUE runs using operator-supplied answer keys."""
import argparse
import json
import os
from pathlib import Path

from .grade_service import grade_archived_job
from .store import Store


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--answer-keys', type=Path, required=True)
    parser.add_argument('--state-dir', default=os.getenv('HOSTED_AI_STATE_DIR'), required=not os.getenv('HOSTED_AI_STATE_DIR'))
    parser.add_argument('--cli-socket', default=os.getenv('HOSTED_AI_CLI_SOCKET'))
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--regrade', action='store_true', help='also replace existing grades, keeping them in private history')
    args = parser.parse_args(argv)
    path, store = args.answer_keys, Store(args.state_dir)
    if path.is_dir():
        keys = {}
        for file in path.glob('*.json'):
            key = json.loads(file.read_text(encoding='utf-8'))
            digest = key.get('paper', {}).get('fileHash') or key.get('fileHash') or file.stem
            keys[digest.lower()] = key
    else:
        keys = json.loads(path.read_text(encoding='utf-8'))
    jobs = store.list_gradeable_archive_runs(regrade=args.regrade)
    counts = dict(total_ungraded=len(jobs), matched=0, graded=0, skipped_not_scoreable=0, errors=0)
    for job, digest in jobs:
        if digest not in keys:
            continue
        counts['matched'] += 1
        if args.dry_run:
            continue
        try:
            grade_archived_job(store, keys[digest], job_id=job, file_hash=digest, cli_socket=args.cli_socket,
                               allow_regrade=args.regrade)
            counts['graded'] += 1
        except Exception as exc:
            counts['skipped_not_scoreable' if getattr(exc, 'code', None) == 'not_scoreable' else 'errors'] += 1
    print(json.dumps(counts))


if __name__ == '__main__':
    main()
