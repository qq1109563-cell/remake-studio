# Public repository privacy cleanup

Source commit `9f9328478a9ca7b2cf4b03925b6329ebf7571d27` was exported into this directory without prior Git history. This copy has not been pushed.

Removed compiled Python `__pycache__` artifacts. The export contains no `data/`, `release/`, `.secret.key`, `settings.json`, `ledger.json`, logs, API keys, screenshots, or test-run output. The customer-guide example path was replaced with a generic fixed-folder description.

Scanned source and text files for local usernames and paths, private domains, account identifiers, credential and token patterns, email markers, and private-network addresses. Loopback development defaults, generic data filenames, and provider documentation URLs remain because they are product behavior or public documentation.
