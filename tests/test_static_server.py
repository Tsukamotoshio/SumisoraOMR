"""The local static server that serves the web UI."""
import socket
import urllib.request

from webui.server import start_server


def test_a_burst_of_connections_is_not_refused():
    # A page opens many connections at once, before the server has accepted any. With the default backlog of 5
    # Windows refuses the rest, and a font that fails to load is never asked for again.
    httpd, base_url, _whitelist = start_server()
    try:
        assert httpd.request_queue_size >= 64
        port = httpd.server_address[1]
        clients = [socket.create_connection(('127.0.0.1', port), timeout=5) for _ in range(40)]
        for client in clients:
            client.close()
        with urllib.request.urlopen(f'{base_url}/fonts/emmentaler-20.otf', timeout=5) as reply:
            assert reply.status == 200
    finally:
        httpd.shutdown()
        httpd.server_close()
