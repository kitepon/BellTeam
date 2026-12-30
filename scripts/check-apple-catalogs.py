#!/usr/bin/env python3
"""Every Apple string catalog has every key in every locale of config/i18n-locales.json, with the same format specifiers as the ja source.
usage: check-apple-catalogs.py   (exit 1 and a list on failure)"""
import json, os, re, sys
root = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
cats = ['ios/BellBot/BellBot/Resources/Localizable.xcstrings', 'ios/BellBot/BellBot/Resources/InfoPlist.xcstrings',
        'ios/BellBot/NotificationService/Localizable.xcstrings', 'ios/BellBot/ShareExtension/Localizable.xcstrings']
locales = [l['apple'] for l in json.load(open(f'{root}/config/i18n-locales.json'))['locales'] if l['id'] != 'ja']
spec = re.compile(r'%(?:\d+\$)?[-+ #0]*\d*(?:\.\d+)?(?:ll|l|h)?[@dsfuxXcC]|%%')
sig = lambda s: sorted(re.sub(r'(?<=%)\d+\$', '', m) for m in spec.findall(s))
bad = []
for c in cats:
    for k, v in json.load(open(f'{root}/{c}', encoding='utf-8'))['strings'].items():
        if not k: continue
        loc = v.get('localizations', {})
        ja = loc['ja']['stringUnit']['value'] if 'ja' in loc else k
        for l in locales:
            entry = loc.get(l, {})
            plural = entry.get('variations', {}).get('plural')
            forms = [f.get('stringUnit', {}).get('value') for f in plural.values()] if plural else [entry.get('stringUnit', {}).get('value')]
            if not all(forms) or (plural and 'other' not in plural): bad.append(f'{c} [{l}] missing: {k[:40]}')
            elif any(sig(t) != sig(ja) for t in forms): bad.append(f'{c} [{l}] placeholders differ: {k[:40]}')
print('\n'.join(bad[:50]) or 'ok'); sys.exit(1 if bad else 0)
