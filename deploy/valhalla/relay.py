#!/usr/bin/env python3
"""Passes connections on between a port and a socket file.

    relay.py <listen> <connect>      each a path, or host:port

With it, valhalla needs no network at all: one relay beside it takes
connections from a socket file in a shared volume, a second one on the
engine's network passes the engine's requests to that file
(../coolify/compose.yaml). It keeps and logs nothing.
"""

import asyncio
import os
import sys


async def copy(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()
    if writer.can_write_eof():
        writer.write_eof()


async def main(listen: str, to: str) -> None:
    open_now = set()  # asyncio itself does not hold on to its tasks

    async def connected(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        open_now.add(task)
        task.add_done_callback(open_now.discard)
        other = None
        try:
            if to.startswith("/"):
                back, other = await asyncio.open_unix_connection(to)
            else:
                back, other = await asyncio.open_connection(*to.rsplit(":", 1))
            async with asyncio.TaskGroup() as both:
                both.create_task(copy(reader, other))
                both.create_task(copy(back, writer))
        except* OSError:
            pass  # one side is gone or not there yet: the engine sees a closed connection
        finally:
            for side in (writer, other):
                if side is not None:
                    side.close()

    if listen.startswith("/"):
        if os.path.exists(listen):
            os.unlink(listen)  # left by the container before
        server = await asyncio.start_unix_server(connected, listen)
    else:
        server = await asyncio.start_server(connected, *listen.rsplit(":", 1))
    await server.serve_forever()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    asyncio.run(main(*sys.argv[1:]))
