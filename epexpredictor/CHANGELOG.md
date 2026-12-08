# Changelog

## 0.1.1 - 2026-12-08

- Security updates for the pinned dependencies in `constraints.txt`. pillow 12.3.0 → 13.0.0 (62 advisories, some critical), certifi 2026.7.22 → 2026.11.20 (removes the compromised emSign CAs, GHSA-6q48-6c7w-9gw2), dnspython 2.9.0 → 2.9.2 (GHSA-vvf4-9x63-8xvv), soupsieve 3.0.3 → 4.0.0 (GHSA-mmhr-3c5m-f64f; beautifulsoup4 4.15.0 accepts it), and the OpenTelemetry packages 1.45.1/0.66b1 → 1.45.2/0.66b2 (GHSA-mf5v-w3w3-f6cg). OSV now reports no known vulnerabilities for any pin.
- Base image `python:3.13-slim-trixie` (Debian 13), was `python:3.13-slim-bookworm`. Debian 12 only gets LTS support now.

## 0.1.0 - 2026-10-13

- First version: [EpexPredictor](https://github.com/b3nn0/EpexPredictor) at upstream commit `1f7954b` (2026-10-10), on Python 3.13 (Debian slim), with dependencies pinned in `constraints.txt`.
- Option: ENTSO-E API key (optional).
- Trained models persist in the add-on's `/data/models`; the API is reachable from other add-ons only (port 80 declared, not mapped).
