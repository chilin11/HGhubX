package com.hghubx.video.playback

/** Session ownership and idle expiry, independent of Android/QNN so races can be checked with a fake clock.
 * All queue submissions share the ownership lock: stop's release cannot land after the next preparation.
 * A fresh Session identity also fences callbacks if a caller reuses the same external token. */
internal class AutoSessionGate(
    private val clock: () -> Long,
    private val scheduler: Scheduler,
    private val enqueue: (Runnable) -> Unit,
    private val release: () -> Unit,
) {
    interface Scheduler {
        fun post(task: Runnable)
        fun postDelayed(task: Runnable, delayMs: Long)
        fun remove(task: Runnable)
    }

    class Session internal constructor(val token: String) {
        internal var ready = false
        internal var lastUse = 0L
        internal lateinit var register: Runnable
        internal lateinit var expire: Runnable
    }

    private val lock = Any()
    @Volatile private var owner: Session? = null

    fun owns(session: Session) = owner === session
    fun current(token: String): Session? = owner?.takeIf { it.token == token }

    fun prepare(token: String, work: (Session) -> Unit): Boolean = synchronized(lock) {
        if (owner != null) return@synchronized false
        val session = Session(token)
        session.expire = Runnable {
            synchronized(lock) {
                if (owner === session && session.ready) {
                    if (clock() - session.lastUse > 5000) stopLocked(session)
                    else scheduler.postDelayed(session.expire, 1000)
                }
            }
        }
        session.register = Runnable {
            synchronized(lock) {
                // removeCallbacks cannot retract a callback already dispatched to the main thread.
                if (owner === session && session.ready) scheduler.postDelayed(session.expire, 1000)
            }
        }
        owner = session
        enqueue(Runnable { work(session) })
        true
    }

    /** Arm only after both models are ready; preparation/compilation has no idle deadline. */
    fun ready(session: Session): Boolean = synchronized(lock) {
        if (owner !== session) return@synchronized false
        if (!session.ready) {
            session.ready = true
            session.lastUse = clock()
            scheduler.post(session.register)
        }
        true
    }

    fun touch(session: Session) = synchronized(lock) {
        if (owner === session && session.ready) session.lastUse = clock()
    }

    fun stop(token: String? = null) = synchronized(lock) {
        val session = owner ?: return@synchronized
        if (token == null || token == session.token) stopLocked(session)
    }

    /** Failed preparation already released its resources on the worker; do not enqueue a second release. */
    fun abandon(session: Session) = synchronized(lock) {
        cancel(session)
        if (owner === session) owner = null
    }

    private fun stopLocked(session: Session) {
        if (owner !== session) return
        owner = null
        cancel(session)
        enqueue(Runnable { release() })
    }

    private fun cancel(session: Session) {
        session.ready = false
        scheduler.remove(session.register)
        scheduler.remove(session.expire)
    }
}
