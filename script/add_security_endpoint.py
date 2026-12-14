#!/usr/bin/env python3
"""Add a security-rules endpoint next to every NGFW NAT-rules endpoint, and collect it wherever
the NAT one is collected.

The topology's rules view reads the security rulebase from /Policies/SecurityRules (REST) or
.../rulebase/security/rules (XML API). Rather than guess each firewall's API version, vsys or
key, this copies the NAT endpoint the operator already made, swaps the resource, and adds the copy
to every connector that collects the NAT one, on the same schedule.

    python3 script/add_security_endpoint.py            # show what would change
    python3 script/add_security_endpoint.py --apply    # commit it

It goes through mgmtd's own settings API (login, /api/settings, /api/settings/commit), so the
change is a normal configuration version: it shows in Config history and can be reverted.
"""
import argparse
import copy
import getpass
import json
import sys
import uuid

import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

NAT_REST, SEC_REST = 'NatRules', 'SecurityRules'
NAT_XML, SEC_XML = '/rulebase/nat/rules', '/rulebase/security/rules'


def xpath_of(ep):
    for p in ep.get('params') or []:
        if p.get('name') == 'xpath':
            return p.get('value', '')
    return ''


def is_nat(ep):
    return ep.get('device_type', 'ngfw') == 'ngfw' and (
        ('/Policies/' + NAT_REST) in (ep.get('path') or '') or NAT_XML in xpath_of(ep))


def is_security(ep):
    return ('/Policies/' + SEC_REST) in (ep.get('path') or '') or SEC_XML in xpath_of(ep)


def as_security(nat):
    sec = copy.deepcopy(nat)
    sec['oid'] = str(uuid.uuid4())
    sec['path'] = (sec.get('path') or '').replace('/Policies/' + NAT_REST, '/Policies/' + SEC_REST)
    for p in sec.get('params') or []:
        if p.get('name') == 'xpath':
            p['value'] = p['value'].replace(NAT_XML, SEC_XML)
    name = nat.get('name') or 'NAT rules'
    for word in ('NAT', 'Nat', 'nat'):
        if word in name:
            sec['name'] = name.replace(word, 'Security', 1)
            break
    else:
        sec['name'] = name + ' (Security)'
    sec['description'] = 'Security rulebase, for the topology rules view (copied from "%s")' % name
    return sec


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--url', default='https://127.0.0.1', help='mgmtd address (default %(default)s)')
    ap.add_argument('--user', default='admin')
    ap.add_argument('--apply', action='store_true', help='commit the change (default: only show it)')
    args = ap.parse_args()

    s = requests.Session()
    s.verify = False
    pw = getpass.getpass('Password for %s: ' % args.user)
    r = s.post(args.url + '/api/login', json={'username': args.user, 'password': pw})
    if not r.ok:
        sys.exit('login failed: HTTP %d %s' % (r.status_code, r.text[:200]))

    r = s.get(args.url + '/api/settings', headers={'Accept': 'application/json'})
    r.raise_for_status()
    conn = ((r.json().get('scopes') or {}).get('pretzel') or {}).get('connector') or {}
    endpoints = list(conn.get('endpoints') or [])
    connectors = list(conn.get('connectors') or [])
    by_oid = {e.get('oid'): e for e in endpoints}

    nats = [e for e in endpoints if is_nat(e)]
    if not nats:
        sys.exit('No NGFW NAT-rules endpoint found. Make one for /Policies/NatRules first, or add '
                 'the security endpoint by hand in Settings > API Connector.')

    # One security endpoint per NAT endpoint; reuse one that already exists for the same host shape.
    added, pair = [], {}
    for nat in nats:
        twin = as_security(nat)
        have = next((e for e in endpoints if is_security(e) and e.get('device_type') == nat.get('device_type')
                     and (e.get('path') == twin['path']) and xpath_of(e) == xpath_of(twin)), None)
        if have:
            pair[nat['oid']] = have['oid']
            print('= endpoint exists : %s  (%s)' % (have.get('name'), have.get('path') or xpath_of(have)))
        else:
            endpoints.append(twin)
            added.append(twin)
            pair[nat['oid']] = twin['oid']
            print('+ endpoint        : %s  (%s %s)' % (twin['name'], twin.get('path'), xpath_of(twin)))

    touched = 0
    for c in connectors:
        items = c.setdefault('items', [])
        have = {i.get('endpoint') for i in items}
        for i in list(items):
            sec = pair.get(i.get('endpoint'))
            if not sec or sec in have:
                continue
            items.append({'endpoint': sec, 'poll_interval_sec': i.get('poll_interval_sec', 3600),
                          'enabled': i.get('enabled', True)})
            have.add(sec)
            touched += 1
            print('+ connector item  : %-28s %s every %ss' % (c.get('name') or c.get('oid'),
                                                           by_oid.get(sec, {}).get('name') or 'Security rules',
                                                           i.get('poll_interval_sec', 3600)))

    if not added and not touched:
        print('Nothing to do: every connector that collects NAT rules already collects security rules.')
        return
    if not args.apply:
        print('\nDry run. Run again with --apply to commit (%d endpoint(s), %d connector item(s)).' % (len(added), touched))
        return

    changes = [{'scope': 'pretzel', 'domain': 'connector', 'values': {'endpoints': endpoints, 'connectors': connectors}}]
    r = s.post(args.url + '/api/settings/commit', json={'changes': changes})
    body = r.json() if r.headers.get('content-type', '').startswith('application/json') else {}
    if not r.ok or (body.get('failed') or 0) > 0 or (body.get('applied') or 0) <= 0:
        sys.exit('commit rejected: HTTP %d %s' % (r.status_code, json.dumps(body)[:400]))
    print('\nCommitted. collectord picks the new items up on reload; the rules view fills on the next poll.')


if __name__ == '__main__':
    main()
