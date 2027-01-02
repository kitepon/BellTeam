#!/usr/bin/env python3
"""Authenticate the fixed diagram-view component; never install or adopt it."""
import sys
from module_artifact_verifier import main

if __name__ == '__main__':
    try:
        main('diagram-view')
    except Exception:
        print('DIAGRAM_VIEW_VERIFICATION_FAILED', file=sys.stderr)
        raise SystemExit(1)
