"""Compose entry point. Public downloads and credential-free instance check."""
import os
from contextlib import asynccontextmanager
from remote_mcp import gateway
from pathlib import Path

from starlette.applications import Starlette
from starlette.responses import Response
from starlette.routing import Mount, Route

from control import Store, create_app
from subscriptions import RequestError, TOKEN


def application(store):
    def download(request):
        token = request.path_params["token"]
        headers = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
        if TOKEN.fullmatch(token):
            try:
                return Response(store.download(token), media_type="application/yaml", headers=headers)
            except RequestError:
                pass
        return Response(status_code=404, headers=headers)

    def identity(request):
        return Response(os.environ["INSTANCE"], headers={"Cache-Control": "no-store"})

    endpoint, remote_lifespan = gateway(store)

    @asynccontextmanager
    async def lifespan(app):
        async with remote_lifespan(app):
            if store.gateway.host:
                store.gateway.thread.start()
            try:
                yield
            finally:
                if store.gateway.host:
                    store.gateway.close()

    return Starlette(lifespan=lifespan, routes=[
        Route("/api/v2/mcp", endpoint, methods=["POST"]),
        Route("/.well-known/viawisp", identity, methods=["GET"]),
        Route("/subscriptions/{token}.yaml", download, methods=["GET", "HEAD"]),
        Mount("/", app=create_app(store)),
    ])


def start():
    os.umask(0o077)
    return application(Store(Path(os.environ["PILOT_DATA_DIR"]), os.environ["PILOT_DATA_KEY"]))
