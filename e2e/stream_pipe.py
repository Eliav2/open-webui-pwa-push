"""
title: Streaming model
description: Web Push E2E only. A plain model that streams its reply word by word, so a chat can be left and come back to while it runs.
"""
import asyncio

WORDS = 120
WORD_S = 0.25


class Pipe:
    async def pipe(self, body: dict):
        async def words():
            for n in range(WORDS):
                yield f"word{n} "
                await asyncio.sleep(WORD_S)
            yield "STREAM-END"
        return words()
