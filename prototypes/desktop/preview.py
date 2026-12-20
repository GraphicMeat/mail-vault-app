"""Launch the packaged MailVault preview on this computer only."""
import argparse
import webbrowser
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class PreviewServer(ThreadingHTTPServer):
    # The desktop app loads many JS modules and fonts together.
    request_queue_size = 128


class PreviewHandler(SimpleHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        if getattr(self, 'path', None) and len(args) > 1 and str(args[1]).startswith('2'):
            return
        super().log_message(fmt, *args)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--no-open', action='store_true')
    parser.add_argument('--port', type=int, default=5197)
    options = parser.parse_args()
    directory = Path(__file__).resolve().parent
    if not (directory / 'App' / 'index.html').is_file():
        parser.error('This launcher needs the packaged App folder.')
    handler = partial(PreviewHandler, directory=str(directory))
    with PreviewServer(('127.0.0.1', options.port), handler) as http:
        url = f'http://127.0.0.1:{http.server_port}/App/'
        print(f'MailVault is running at {url}\nPress Control-C to stop.', flush=True)
        if not options.no_open:
            webbrowser.open(url)
        try:
            http.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main()
