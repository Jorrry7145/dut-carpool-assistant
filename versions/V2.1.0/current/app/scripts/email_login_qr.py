#!/usr/bin/env python3
import argparse
import email
import email.header
import email.utils
import imaplib
import json
import os
import re
import socket
import ssl
import sys
from email import policy


def decode_header(value):
    parts = []
    for text, charset in email.header.decode_header(str(value or '')):
        if isinstance(text, bytes):
            parts.append(text.decode(charset or 'utf-8', errors='replace'))
        else:
            parts.append(text)
    return ''.join(parts)


def text_body(message):
    plain = []
    html = []
    for part in message.walk():
        if part.is_multipart() or part.get_content_disposition() == 'attachment':
            continue
        content_type = part.get_content_type()
        if content_type not in ('text/plain', 'text/html'):
            continue
        try:
            content = part.get_content()
        except Exception:
            continue
        if content_type == 'text/plain':
            plain.append(content)
        else:
            html.append(re.sub(r'<[^>]+>', ' ', content))
    value = '\n'.join(plain or html)
    return re.sub(r'\s+', ' ', value).strip()[:8000]


def parse_message(raw, uid=0):
    message = email.message_from_bytes(raw, policy=policy.default)
    date = None
    try:
        parsed = email.utils.parsedate_to_datetime(str(message.get('Date', '')))
        date = parsed.isoformat() if parsed else None
    except Exception:
        pass
    return {
        'uid': int(uid),
        'from': email.utils.parseaddr(str(message.get('From', '')))[1].lower(),
        'to': email.utils.parseaddr(str(message.get('To', '')))[1].lower(),
        'subject': decode_header(message.get('Subject', '')),
        'messageId': str(message.get('Message-ID', '')).strip(),
        'date': date,
        'text': text_body(message),
    }


def connect():
    username = os.environ.get('QQBOT_SMTP_USER', '').strip()
    password = os.environ.get('QQBOT_SMTP_PASS', '')
    host = os.environ.get('QQBOT_IMAP_HOST', 'imap.qq.com')
    port = int(os.environ.get('QQBOT_IMAP_PORT', '993'))
    if not username or not password:
        raise RuntimeError('IMAP credentials are not configured')
    socket.setdefaulttimeout(15)
    client = imaplib.IMAP4_SSL(host, port, ssl_context=ssl.create_default_context())
    client.login(username, password)
    return client


def max_uid(client):
    status, data = client.status('INBOX', '(UIDNEXT)')
    if status != 'OK':
        raise RuntimeError('IMAP UIDNEXT query failed')
    match = re.search(rb'UIDNEXT\s+(\d+)', data[0] or b'')
    return max(0, int(match.group(1)) - 1) if match else 0


def fetch_after(client, after_uid):
    status, _ = client.select('INBOX', readonly=True)
    if status != 'OK':
        raise RuntimeError('IMAP INBOX selection failed')
    status, data = client.uid('search', None, f'UID {after_uid + 1}:*')
    if status != 'OK':
        raise RuntimeError('IMAP UID search failed')
    uids = [int(value) for value in (data[0] or b'').split()]
    messages = []
    for uid in uids[:50]:
        status, fetched = client.uid('fetch', str(uid), '(BODY.PEEK[])')
        if status != 'OK':
            raise RuntimeError(f'IMAP UID fetch failed: {uid}')
        raw = next((part[1] for part in fetched if isinstance(part, tuple) and isinstance(part[1], bytes)), None)
        if raw:
            messages.append(parse_message(raw, uid))
    return messages


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=('maxuid', 'fetch', 'parse'))
    parser.add_argument('--after-uid', type=int, default=0)
    args = parser.parse_args()
    if args.command == 'parse':
        result = parse_message(sys.stdin.buffer.read())
        print(json.dumps(result, ensure_ascii=False))
        return
    client = connect()
    try:
        if args.command == 'maxuid':
            result = {'maxUid': max_uid(client)}
        else:
            result = {'messages': fetch_after(client, args.after_uid)}
        print(json.dumps(result, ensure_ascii=False))
    finally:
        try:
            client.logout()
        except Exception:
            pass


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(f'email-login-qr helper failed: {type(error).__name__}: {error}', file=sys.stderr)
        sys.exit(1)
