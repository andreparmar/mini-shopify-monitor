#!/usr/bin/env python3
"""A&F + Shopify monitor — command-line app.

    python3 cli.py                 interactive app (dashboard, watches, deals, account, Discord, server, deploy)
    python3 cli.py status          dashboard, then exit
    python3 cli.py deploy          deploy config.json / committed code
    python3 cli.py logs [alerts|restock|deals|all]
    python3 cli.py report [hours]

The app lives in monitor_cli/ (one module per screen).
"""
from monitor_cli.app import main

if __name__ == "__main__":
    main()
