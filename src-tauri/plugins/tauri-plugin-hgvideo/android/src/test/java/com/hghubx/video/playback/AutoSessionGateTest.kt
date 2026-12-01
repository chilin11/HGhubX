package com.hghubx.video.playback

import org.junit.Assert.*
import org.junit.Test
import java.util.ArrayDeque

/** Deterministic worker/Handler interleavings; no device, Android runtime, model, media or audio. */
class AutoSessionGateTest {
    private class Scheduled(val task: Runnable, val due: Long)
    private class Fixture {
        var time = 0L
        val pending = ArrayList<Scheduled>()
        val worker = ArrayDeque<Runnable>()
        val events = ArrayList<String>()
        var releases = 0
        val gate = AutoSessionGate(
            clock = { time },
            scheduler = object : AutoSessionGate.Scheduler {
                override fun post(task: Runnable) { pending += Scheduled(task, time) }
                override fun postDelayed(task: Runnable, delayMs: Long) { pending += Scheduled(task, time + delayMs) }
                override fun remove(task: Runnable) { pending.removeAll { it.task === task } }
            },
            enqueue = { worker.addLast(it) },
            release = { releases++; events += "release" },
        )
        fun drainWorker() { while (worker.isNotEmpty()) worker.removeFirst().run() }
        fun dispatchDue() {
            while (true) {
                val item = pending.filter { it.due <= time }.minByOrNull { it.due } ?: return
                pending.remove(item); item.task.run()
            }
        }
        fun begin(token: String): AutoSessionGate.Session {
            var session: AutoSessionGate.Session? = null
            assertTrue(gate.prepare(token) { session=it; events += "prepare:$token" })
            drainWorker()
            return requireNotNull(session)
        }
        fun ready(session: AutoSessionGate.Session) {
            assertTrue(gate.ready(session)); dispatchDue()
        }
    }

    @Test fun preparationLongerThanFiveSecondsHasNoTimer() {
        val f=Fixture(); val session=f.begin("slow-model")
        f.time=20_000; f.dispatchDue()
        assertTrue(f.pending.isEmpty()); assertTrue(f.gate.owns(session)); assertEquals(0,f.releases)
        f.ready(session)
        assertEquals(21_000L,f.pending.single().due)
        f.time=24_999; f.dispatchDue(); assertTrue(f.gate.owns(session))
        f.time=26_001; f.dispatchDue(); f.drainWorker()
        assertFalse(f.gate.owns(session)); assertEquals(1,f.releases)
    }

    @Test fun dispatchedOldExpiryCannotCancelNewSlowPreparation() {
        val f=Fixture(); val old=f.begin("old"); f.ready(old)
        val alreadyDispatched=f.pending.single().task
        f.gate.stop("old")
        assertTrue(f.pending.isEmpty())
        val next=f.begin("new")
        f.time=10_000; alreadyDispatched.run(); f.dispatchDue(); f.drainWorker()
        assertTrue(f.gate.owns(next)); assertTrue(f.pending.isEmpty()); assertEquals(1,f.releases)
        f.ready(next); assertEquals(11_000L,f.pending.single().due)
    }

    @Test fun delayedRegistrationIsRemovedAndCannotRearmAfterStop() {
        val f=Fixture(); val old=f.begin("old"); assertTrue(f.gate.ready(old))
        val alreadyDispatched=f.pending.single().task // main.post registration has not run yet
        f.gate.stop("old"); assertTrue(f.pending.isEmpty())
        val next=f.begin("new"); f.time=20_000
        alreadyDispatched.run()
        assertTrue(f.pending.isEmpty()); assertTrue(f.gate.owns(next)); assertEquals(1,f.releases)
    }

    @Test fun reusedTokenStillRejectsBothOldCallbacks() {
        val f=Fixture(); val old=f.begin("same"); assertTrue(f.gate.ready(old))
        val register=f.pending.single().task; f.dispatchDue(); val expire=f.pending.single().task
        f.gate.stop("same"); val next=f.begin("same"); f.ready(next)
        val currentTimer=f.pending.single().task
        f.time=100_000; register.run(); expire.run()
        assertTrue(f.gate.owns(next)); assertEquals(1,f.pending.size)
        assertSame(currentTimer,f.pending.single().task); assertFalse(f.gate.ready(old))
    }

    @Test fun touchRefreshesOnlyTheReadyCurrentSession() {
        val f=Fixture(); val old=f.begin("old"); f.ready(old); f.gate.stop("old")
        val next=f.begin("new"); f.ready(next)
        f.time=4_000; f.gate.touch(next)
        f.time=8_500; f.gate.touch(old); f.dispatchDue()
        assertTrue(f.gate.owns(next))
        f.time=10_001; f.dispatchDue(); f.drainWorker()
        assertFalse(f.gate.owns(next)); assertEquals(2,f.releases)
    }

    @Test fun failedOrCancelledPreparationCannotFinishTheNextSession() {
        val f=Fixture(); val old=f.begin("old")
        f.gate.abandon(old); assertTrue(f.pending.isEmpty())
        val next=f.begin("new")
        f.gate.abandon(old)
        assertFalse(f.gate.ready(old)); assertTrue(f.gate.owns(next)); assertTrue(f.pending.isEmpty())
        assertEquals(0,f.releases)
    }

    @Test fun staleStopTokenCannotReleaseTheCurrentSession() {
        val f=Fixture(); val old=f.begin("old"); f.ready(old); f.gate.stop("old")
        val next=f.begin("new"); f.ready(next)
        f.gate.stop("old"); f.drainWorker()
        assertTrue(f.gate.owns(next)); assertEquals(1,f.pending.size); assertEquals(1,f.releases)
        f.gate.stop(); assertTrue(f.pending.isEmpty()); f.drainWorker(); assertEquals(2,f.releases)
    }

    @Test fun releaseIsQueuedBeforeTheNextPreparation() {
        val f=Fixture(); val old=f.begin("old"); f.ready(old)
        f.gate.stop("old")
        assertTrue(f.gate.prepare("new") { f.events += "prepare:new" })
        f.drainWorker()
        assertEquals(listOf("prepare:old","release","prepare:new"),f.events)
    }
}
