import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import type { ResolvedTerminalSkinId } from '@/lib/terminalSkins'
import { cn } from '@/lib/utils'
import '../terminalSkins.css'

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hexToRgba(hex: string, alpha: number): string {
  const raw = hex.replace('#', '')
  const expanded =
    raw.length === 3
      ? raw
          .split('')
          .map((char) => char + char)
          .join('')
      : raw
  const value = Number.parseInt(expanded, 16)
  if (!Number.isFinite(value)) return `rgba(255, 255, 255, ${alpha})`
  const r = (value >> 16) & 255
  const g = (value >> 8) & 255
  const b = value & 255
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function usePrefersReducedMotion(): boolean {
  const profileReduced = () =>
    typeof document !== 'undefined' && document.documentElement.dataset.reduceEffects === '1'
  const [reduced, setReduced] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches || profileReduced()
  })

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(query.matches || profileReduced())
    query.addEventListener('change', onChange)
    window.addEventListener('gitmgr:performance-profile', onChange)
    return () => {
      query.removeEventListener('change', onChange)
      window.removeEventListener('gitmgr:performance-profile', onChange)
    }
  }, [])

  return reduced
}

/* ------------------------------------------------------------------ */
/* Canvas particle simulations                                         */
/* ------------------------------------------------------------------ */

interface SkinSimulation {
  resize(width: number, height: number): void
  draw(ctx: CanvasRenderingContext2D, timeMs: number, dt: number, advance: boolean): void
}

function createSnowSimulation(compact: boolean): SkinSimulation {
  const rng = mulberry32(0x5eed51)
  let w = 0
  let h = 0
  let flakes: Array<{
    x: number
    y: number
    r: number
    vy: number
    drift: number
    amp: number
    freq: number
    phase: number
    alpha: number
  }> = []

  const spawn = (initial: boolean) => {
    const big = rng() < 0.14
    return {
      x: rng() * w,
      y: initial ? rng() * h : -8 - rng() * 24,
      r: big ? 2.4 + rng() * 1.5 : 0.7 + rng() * 1.5,
      vy: 12 + rng() * 26 + (big ? 8 : 0),
      drift: -4 + rng() * 8,
      amp: 6 + rng() * 20,
      freq: 0.4 + rng() * 0.9,
      phase: rng() * Math.PI * 2,
      alpha: big ? 0.25 + rng() * 0.25 : 0.4 + rng() * 0.45
    }
  }
  const targetCount = () =>
    Math.round(clamp((w * h) / 9000, 16, 90) * (compact ? 0.55 : 1))

  return {
    resize(width, height) {
      const had = w > 2 && h > 2 && flakes.length > 0
      if (had) {
        const sx = width / w
        const sy = height / h
        for (const flake of flakes) {
          flake.x *= sx
          flake.y *= sy
        }
      }
      w = width
      h = height
      if (!had) {
        flakes = Array.from({ length: targetCount() }, () => spawn(true))
        return
      }
      const target = targetCount()
      if (flakes.length < target) {
        while (flakes.length < target) flakes.push(spawn(true))
      } else if (flakes.length > target + 4) {
        flakes.length = target
      }
    },
    draw(ctx, timeMs, dt, advance) {
      const t = timeMs / 1000
      ctx.clearRect(0, 0, w, h)
      for (const flake of flakes) {
        if (advance) {
          flake.y += flake.vy * dt
          flake.x += flake.drift * dt
          if (flake.y > h + 12) Object.assign(flake, spawn(false))
          if (flake.x > w + 12) flake.x = -12
          else if (flake.x < -12) flake.x = w + 12
        }
        const x = flake.x + Math.sin(t * flake.freq + flake.phase) * flake.amp
        ctx.fillStyle = '#ffffff'
        if (flake.r > 2.2) {
          ctx.globalAlpha = flake.alpha * 0.26
          ctx.beginPath()
          ctx.arc(x, flake.y, flake.r * 2.6, 0, Math.PI * 2)
          ctx.fill()
        }
        ctx.globalAlpha = flake.alpha
        ctx.beginPath()
        ctx.arc(x, flake.y, flake.r, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
    }
  }
}

const GOLD_COLORS = ['#ffd166', '#ffc04d', '#ff9f5a', '#ffe6a3']

function createSpringSimulation(compact: boolean): SkinSimulation {
  const rng = mulberry32(0x5f1a6)
  let w = 0
  let h = 0
  let sparks: Array<{
    x: number
    y: number
    r: number
    vy: number
    vx: number
    amp: number
    freq: number
    phase: number
    twinkle: number
    color: string
    foil: boolean
    rot: number
    spin: number
  }> = []

  const spawn = (initial: boolean) => {
    const color = GOLD_COLORS[Math.floor(rng() * GOLD_COLORS.length)]
    if (rng() < 0.28) {
      return {
        x: rng() * w,
        y: initial ? rng() * h : -8,
        r: 1.6 + rng() * 1.4,
        vy: 14 + rng() * 16,
        vx: -6 + rng() * 12,
        amp: 8 + rng() * 16,
        freq: 0.6 + rng(),
        phase: rng() * Math.PI * 2,
        twinkle: 1,
        color,
        foil: true,
        rot: rng() * Math.PI,
        spin: -2 + rng() * 4
      }
    }
    return {
      x: rng() * w,
      y: initial ? rng() * h : h + 8,
      r: 0.8 + rng() * 1.8,
      vy: -(9 + rng() * 22),
      vx: -4 + rng() * 8,
      amp: 6 + rng() * 16,
      freq: 0.3 + rng() * 0.8,
      phase: rng() * Math.PI * 2,
      twinkle: 1.2 + rng() * 2.4,
      color,
      foil: false,
      rot: 0,
      spin: 0
    }
  }
  const targetCount = () =>
    Math.round(clamp((w * h) / 14000, 14, 64) * (compact ? 0.55 : 1))

  return {
    resize(width, height) {
      const had = w > 2 && h > 2 && sparks.length > 0
      if (had) {
        const sx = width / w
        const sy = height / h
        for (const spark of sparks) {
          spark.x *= sx
          spark.y *= sy
        }
      }
      w = width
      h = height
      if (!had) {
        sparks = Array.from({ length: targetCount() }, () => spawn(true))
        return
      }
      const target = targetCount()
      if (sparks.length < target) {
        while (sparks.length < target) sparks.push(spawn(true))
      } else if (sparks.length > target + 4) {
        sparks.length = target
      }
    },
    draw(ctx, timeMs, dt, advance) {
      const t = timeMs / 1000
      ctx.clearRect(0, 0, w, h)
      for (const spark of sparks) {
        if (advance) {
          spark.y += spark.vy * dt
          spark.x += spark.vx * dt
          spark.rot += spark.spin * dt
          if (spark.foil) {
            if (spark.y > h + 10) Object.assign(spark, spawn(false))
          } else if (spark.y < -14) {
            Object.assign(spark, spawn(false))
          }
          if (spark.x > w + 14) spark.x = -14
          else if (spark.x < -14) spark.x = w + 14
        }
        const x = spark.x + Math.sin(t * spark.freq + spark.phase) * spark.amp
        if (spark.foil) {
          ctx.save()
          ctx.translate(x, spark.y)
          ctx.rotate(spark.rot)
          ctx.globalAlpha = 0.72
          ctx.fillStyle = spark.color
          ctx.fillRect(-spark.r, -spark.r * 0.55, spark.r * 2, spark.r * 1.1)
          ctx.restore()
          ctx.globalAlpha = 1
          continue
        }
        const twinkle = 0.4 + 0.6 * (0.5 + 0.5 * Math.sin(t * spark.twinkle + spark.phase))
        ctx.globalCompositeOperation = 'lighter'
        ctx.fillStyle = spark.color
        ctx.globalAlpha = 0.16 * twinkle
        ctx.beginPath()
        ctx.arc(x, spark.y, spark.r * 3.8, 0, Math.PI * 2)
        ctx.fill()
        ctx.globalAlpha = 0.95 * twinkle
        ctx.beginPath()
        ctx.arc(x, spark.y, spark.r, 0, Math.PI * 2)
        ctx.fill()
        ctx.globalCompositeOperation = 'source-over'
      }
      ctx.globalAlpha = 1
    }
  }
}

function createMidautumnSimulation(compact: boolean): SkinSimulation {
  const rng = mulberry32(0x3a17)
  let w = 0
  let h = 0
  let stars: Array<{
    x: number
    y: number
    r: number
    phase: number
    speed: number
    alpha: number
    warm: boolean
  }> = []
  let lanterns: Array<{
    x: number
    y: number
    size: number
    vy: number
    amp: number
    freq: number
    phase: number
    pulse: number
  }> = []

  const spawnLantern = (initial: boolean) => ({
    x: rng() * w,
    y: initial ? rng() * h : h + 16 + rng() * 30,
    size: 5 + rng() * 6.5,
    vy: -(7 + rng() * 12),
    amp: 8 + rng() * 20,
    freq: 0.25 + rng() * 0.35,
    phase: rng() * Math.PI * 2,
    pulse: 1.4 + rng() * 1.8
  })

  return {
    resize(width, height) {
      const had = w > 2 && h > 2 && stars.length > 0
      if (had) {
        const sx = width / w
        const sy = height / h
        for (const star of stars) {
          star.x *= sx
          star.y *= sy
        }
        for (const lantern of lanterns) {
          lantern.x *= sx
          lantern.y *= sy
        }
        w = width
        h = height
        return
      }
      w = width
      h = height
      const starCount = Math.round(clamp((w * h) / 7000, 26, 120) * (compact ? 0.55 : 1))
      stars = Array.from({ length: starCount }, () => ({
        x: rng() * w,
        y: rng() * h,
        r: 0.4 + Math.pow(rng(), 2) * 1.3,
        phase: rng() * Math.PI * 2,
        speed: 0.6 + rng() * 1.8,
        alpha: 0.35 + rng() * 0.55,
        warm: rng() < 0.25
      }))
      lanterns = Array.from({ length: compact ? 4 : 6 }, () => spawnLantern(true))
    },
    draw(ctx, timeMs, dt, advance) {
      const t = timeMs / 1000
      ctx.clearRect(0, 0, w, h)
      for (const star of stars) {
        const twinkle = 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(t * star.speed + star.phase))
        ctx.globalAlpha = star.alpha * twinkle
        ctx.fillStyle = star.warm ? '#ffe9b8' : '#e8f1ff'
        ctx.beginPath()
        ctx.arc(star.x, star.y, star.r, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalCompositeOperation = 'lighter'
      for (const lantern of lanterns) {
        if (advance) {
          lantern.y += lantern.vy * dt
          if (lantern.y < -30) Object.assign(lantern, spawnLantern(false))
        }
        const x = lantern.x + Math.sin(t * lantern.freq + lantern.phase) * lantern.amp
        const pulse = 0.82 + 0.18 * Math.sin(t * lantern.pulse + lantern.phase)
        ctx.fillStyle = '#ffb85c'
        ctx.globalAlpha = 0.07 * pulse
        ctx.beginPath()
        ctx.arc(x, lantern.y, lantern.size * 4.4, 0, Math.PI * 2)
        ctx.fill()
        ctx.globalAlpha = 0.16 * pulse
        ctx.beginPath()
        ctx.arc(x, lantern.y, lantern.size * 2.2, 0, Math.PI * 2)
        ctx.fill()
        ctx.globalAlpha = 0.92 * pulse
        ctx.beginPath()
        ctx.ellipse(x, lantern.y, lantern.size * 0.62, lantern.size * 0.82, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = '#fff0c2'
        ctx.globalAlpha = 0.6 * pulse
        ctx.beginPath()
        ctx.ellipse(
          x,
          lantern.y + lantern.size * 0.08,
          lantern.size * 0.28,
          lantern.size * 0.42,
          0,
          0,
          Math.PI * 2
        )
        ctx.fill()
        ctx.fillStyle = '#ff9a4a'
        ctx.globalAlpha = 0.55
        ctx.fillRect(
          x - lantern.size * 0.32,
          lantern.y + lantern.size * 0.7,
          lantern.size * 0.64,
          lantern.size * 0.2
        )
      }
      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = 1
    }
  }
}

const HALLOWEEN_COLORS = ['#ffb347', '#ff8a4c', '#d183ff', '#ffd08a']

function createHalloweenSimulation(compact: boolean): SkinSimulation {
  const rng = mulberry32(0xa110ee)
  let w = 0
  let h = 0
  let motes: Array<{
    x: number
    y: number
    r: number
    vy: number
    vx: number
    amp: number
    freq: number
    phase: number
    twinkle: number
    color: string
  }> = []

  const spawn = (initial: boolean) => ({
    x: rng() * w,
    y: initial ? rng() * h : rng() < 0.72 ? h + 8 : -8,
    r: 0.7 + rng() * 1.6,
    vy: rng() < 0.72 ? -(5 + rng() * 13) : 6 + rng() * 10,
    vx: -5 + rng() * 10,
    amp: 8 + rng() * 18,
    freq: 0.25 + rng() * 0.6,
    phase: rng() * Math.PI * 2,
    twinkle: 1 + rng() * 2.2,
    color: HALLOWEEN_COLORS[Math.floor(rng() * HALLOWEEN_COLORS.length)]
  })
  const targetCount = () =>
    Math.round(clamp((w * h) / 17000, 12, 46) * (compact ? 0.55 : 1))

  return {
    resize(width, height) {
      const had = w > 2 && h > 2 && motes.length > 0
      if (had) {
        const sx = width / w
        const sy = height / h
        for (const mote of motes) {
          mote.x *= sx
          mote.y *= sy
        }
      }
      w = width
      h = height
      if (!had) {
        motes = Array.from({ length: targetCount() }, () => spawn(true))
        return
      }
      const target = targetCount()
      if (motes.length < target) {
        while (motes.length < target) motes.push(spawn(true))
      } else if (motes.length > target + 4) {
        motes.length = target
      }
    },
    draw(ctx, timeMs, dt, advance) {
      const t = timeMs / 1000
      ctx.clearRect(0, 0, w, h)
      for (const mote of motes) {
        if (advance) {
          mote.y += mote.vy * dt
          mote.x += mote.vx * dt
          if (mote.vy < 0 && mote.y < -12) {
            Object.assign(mote, spawn(false), { y: h + 8, vy: -Math.abs(mote.vy) })
          } else if (mote.vy > 0 && mote.y > h + 12) {
            Object.assign(mote, spawn(false), { y: -8, vy: Math.abs(mote.vy) })
          }
          if (mote.x > w + 12) mote.x = -12
          else if (mote.x < -12) mote.x = w + 12
        }
        const x = mote.x + Math.sin(t * mote.freq + mote.phase) * mote.amp
        const twinkle = 0.32 + 0.68 * (0.5 + 0.5 * Math.sin(t * mote.twinkle + mote.phase))
        ctx.globalCompositeOperation = 'lighter'
        ctx.fillStyle = mote.color
        ctx.globalAlpha = 0.14 * twinkle
        ctx.beginPath()
        ctx.arc(x, mote.y, mote.r * 3.6, 0, Math.PI * 2)
        ctx.fill()
        ctx.globalAlpha = 0.85 * twinkle
        ctx.beginPath()
        ctx.arc(x, mote.y, mote.r, 0, Math.PI * 2)
        ctx.fill()
        ctx.globalCompositeOperation = 'source-over'
      }
      ctx.globalAlpha = 1
    }
  }
}

const PETAL_COLORS = ['#ffb7d0', '#ff9ec4', '#ffd0e0', '#ff8fb8', '#ffe0eb']

function createSakuraSimulation(compact: boolean): SkinSimulation {
  const rng = mulberry32(0x5a4b)
  let w = 0
  let h = 0
  let petals: Array<{
    x: number
    y: number
    size: number
    vx: number
    vy: number
    rot: number
    spin: number
    flipFreq: number
    phase: number
    amp: number
    freq: number
    color: string
    alpha: number
  }> = []

  const spawn = (initial: boolean) => ({
    x: initial ? rng() * w : rng() * (w + 40) - 20,
    y: initial ? rng() * h : -10 - rng() * 20,
    size: 3.4 + rng() * 4.6,
    vx: 8 + rng() * 18,
    vy: 20 + rng() * 28,
    rot: rng() * Math.PI * 2,
    spin: -1.6 + rng() * 3.2,
    flipFreq: 0.9 + rng() * 1.8,
    phase: rng() * Math.PI * 2,
    amp: 10 + rng() * 18,
    freq: 0.4 + rng() * 0.7,
    color: PETAL_COLORS[Math.floor(rng() * PETAL_COLORS.length)],
    alpha: 0.55 + rng() * 0.35
  })
  const targetCount = () =>
    Math.round(clamp((w * h) / 20000, 8, 42) * (compact ? 0.55 : 1))

  return {
    resize(width, height) {
      const had = w > 2 && h > 2 && petals.length > 0
      if (had) {
        const sx = width / w
        const sy = height / h
        for (const petal of petals) {
          petal.x *= sx
          petal.y *= sy
        }
      }
      w = width
      h = height
      if (!had) {
        petals = Array.from({ length: targetCount() }, () => spawn(true))
        return
      }
      const target = targetCount()
      if (petals.length < target) {
        while (petals.length < target) petals.push(spawn(true))
      } else if (petals.length > target + 4) {
        petals.length = target
      }
    },
    draw(ctx, timeMs, dt, advance) {
      const t = timeMs / 1000
      ctx.clearRect(0, 0, w, h)
      for (const petal of petals) {
        if (advance) {
          petal.x += petal.vx * dt
          petal.y += petal.vy * dt
          petal.rot += petal.spin * dt
          if (petal.y > h + 12 || petal.x > w + 18) Object.assign(petal, spawn(false))
        }
        const x = petal.x + Math.sin(t * petal.freq + petal.phase) * petal.amp
        const flip = 0.42 + 0.58 * Math.abs(Math.sin(t * petal.flipFreq + petal.phase))
        ctx.save()
        ctx.translate(x, petal.y)
        ctx.rotate(petal.rot)
        ctx.scale(flip, 1)
        ctx.globalAlpha = petal.alpha
        ctx.fillStyle = petal.color
        ctx.beginPath()
        ctx.moveTo(0, -petal.size)
        ctx.bezierCurveTo(
          petal.size * 0.95,
          -petal.size * 0.5,
          petal.size * 0.75,
          petal.size * 0.6,
          0,
          petal.size
        )
        ctx.bezierCurveTo(
          -petal.size * 0.75,
          petal.size * 0.6,
          -petal.size * 0.95,
          -petal.size * 0.5,
          0,
          -petal.size
        )
        ctx.fill()
        ctx.restore()
      }
      ctx.globalAlpha = 1
    }
  }
}

const STAR_COLORS = ['#ffffff', '#cfe4ff', '#ffe9b8', '#b8f3ff']

function createStarrySimulation(compact: boolean): SkinSimulation {
  const rng = mulberry32(0x57a77)
  let w = 0
  let h = 0
  let stars: Array<{
    x: number
    y: number
    r: number
    phase: number
    speed: number
    alpha: number
    color: string
  }> = []
  let meteorActive = false
  let meteorStart = 0
  let meteorX0 = 0
  let meteorY0 = 0
  let meteorVx = 0
  let meteorVy = 0
  const meteorDuration = 0.85
  let nextShotAt = 4

  return {
    resize(width, height) {
      const had = w > 2 && h > 2 && stars.length > 0
      if (had) {
        const sx = width / w
        const sy = height / h
        for (const star of stars) {
          star.x *= sx
          star.y *= sy
        }
      }
      w = width
      h = height
      if (!had) {
        const count = Math.round(clamp((w * h) / 5200, 36, 140) * (compact ? 0.55 : 1))
        stars = Array.from({ length: count }, () => ({
          x: rng() * w,
          y: rng() * h,
          r: 0.45 + Math.pow(rng(), 2) * 1.5,
          phase: rng() * Math.PI * 2,
          speed: 0.6 + rng() * 2.1,
          alpha: 0.35 + rng() * 0.55,
          color: STAR_COLORS[Math.floor(rng() * STAR_COLORS.length)]
        }))
        return
      }
      const target = Math.round(clamp((w * h) / 5200, 36, 140) * (compact ? 0.55 : 1))
      if (stars.length < target) {
        while (stars.length < target) {
          stars.push({
            x: rng() * w,
            y: rng() * h,
            r: 0.45 + Math.pow(rng(), 2) * 1.5,
            phase: rng() * Math.PI * 2,
            speed: 0.6 + rng() * 2.1,
            alpha: 0.35 + rng() * 0.55,
            color: STAR_COLORS[Math.floor(rng() * STAR_COLORS.length)]
          })
        }
      } else if (stars.length > target + 6) {
        stars.length = target
      }
    },
    draw(ctx, timeMs, dt, advance) {
      const t = timeMs / 1000
      ctx.clearRect(0, 0, w, h)
      for (const star of stars) {
        const twinkle = 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(t * star.speed + star.phase))
        ctx.globalAlpha = star.alpha * twinkle
        ctx.fillStyle = star.color
        ctx.beginPath()
        ctx.arc(star.x, star.y, star.r, 0, Math.PI * 2)
        ctx.fill()
        if (star.r > 1.35) {
          const len = star.r * 3.4
          ctx.globalAlpha = star.alpha * twinkle * 0.4
          ctx.strokeStyle = star.color
          ctx.lineWidth = 0.7
          ctx.beginPath()
          ctx.moveTo(star.x - len, star.y)
          ctx.lineTo(star.x + len, star.y)
          ctx.moveTo(star.x, star.y - len)
          ctx.lineTo(star.x, star.y + len)
          ctx.stroke()
        }
      }
      if (advance) {
        if (!meteorActive && t > nextShotAt) {
          meteorActive = true
          meteorStart = t
          meteorX0 = w * (0.35 + rng() * 0.55)
          meteorY0 = h * (0.03 + rng() * 0.22)
          meteorVx = -(w * (0.42 + rng() * 0.16)) / meteorDuration
          meteorVy = (h * (0.16 + rng() * 0.1)) / meteorDuration
        }
        if (meteorActive) {
          const progress = (t - meteorStart) / meteorDuration
          if (progress >= 1) {
            meteorActive = false
            nextShotAt = t + 4.5 + rng() * 5
          } else {
            const headX = meteorX0 + meteorVx * (t - meteorStart)
            const headY = meteorY0 + meteorVy * (t - meteorStart)
            const tailX = headX - meteorVx * 0.17
            const tailY = headY - meteorVy * 0.17
            const fade = Math.sin(Math.min(1, progress) * Math.PI)
            const gradient = ctx.createLinearGradient(tailX, tailY, headX, headY)
            gradient.addColorStop(0, 'rgba(200, 230, 255, 0)')
            gradient.addColorStop(1, `rgba(235, 246, 255, ${0.85 * fade})`)
            ctx.globalCompositeOperation = 'lighter'
            ctx.globalAlpha = 1
            ctx.strokeStyle = gradient
            ctx.lineWidth = 1.7
            ctx.lineCap = 'round'
            ctx.beginPath()
            ctx.moveTo(tailX, tailY)
            ctx.lineTo(headX, headY)
            ctx.stroke()
            ctx.fillStyle = '#ffffff'
            ctx.globalAlpha = 0.9 * fade
            ctx.beginPath()
            ctx.arc(headX, headY, 1.5, 0, Math.PI * 2)
            ctx.fill()
            ctx.globalCompositeOperation = 'source-over'
          }
        }
      }
      ctx.globalAlpha = 1
    }
  }
}

function createSkinSimulation(
  skin: ResolvedTerminalSkinId,
  compact: boolean
): SkinSimulation {
  switch (skin) {
    case 'christmas':
      return createSnowSimulation(compact)
    case 'spring':
      return createSpringSimulation(compact)
    case 'midautumn':
      return createMidautumnSimulation(compact)
    case 'halloween':
      return createHalloweenSimulation(compact)
    case 'sakura':
      return createSakuraSimulation(compact)
    case 'starry':
      return createStarrySimulation(compact)
  }
}

function SkinCanvas({
  skin,
  animate,
  compact
}: {
  skin: ResolvedTerminalSkinId
  animate: boolean
  compact: boolean
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const parent = canvas?.parentElement
    const ctx = canvas?.getContext('2d')
    if (!canvas || !parent || !ctx) return

    const simulation = createSkinSimulation(skin, compact)
    let width = 0
    let height = 0
    let raf = 0
    let last = 0
    let elapsed = 0
    let visible = true
    let disposed = false

    const resize = () => {
      const rect = parent.getBoundingClientRect()
      width = Math.max(1, Math.round(rect.width))
      height = Math.max(1, Math.round(rect.height))
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
      const pixelWidth = Math.max(1, Math.round(width * dpr))
      const pixelHeight = Math.max(1, Math.round(height * dpr))
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      simulation.resize(width, height)
      if (!animate) simulation.draw(ctx, 0, 0, false)
    }

    resize()
    const resizeObserver = new ResizeObserver(resize)
    resizeObserver.observe(parent)
    const intersectionObserver = new IntersectionObserver((entries) => {
      visible = entries[0]?.isIntersecting ?? true
    })
    intersectionObserver.observe(parent)

    if (animate) {
      const tick = (now: number) => {
        if (disposed) return
        raf = window.requestAnimationFrame(tick)
        if (!visible || document.hidden) {
          last = now
          return
        }
        const dt = last ? Math.min(0.05, Math.max(0, (now - last) / 1000)) : 0
        last = now
        elapsed += dt * 1000
        simulation.draw(ctx, elapsed, dt, true)
      }
      raf = window.requestAnimationFrame(tick)
    } else {
      simulation.draw(ctx, 0, 0, false)
    }

    return () => {
      disposed = true
      resizeObserver.disconnect()
      intersectionObserver.disconnect()
      window.cancelAnimationFrame(raf)
    }
  }, [animate, compact, skin])

  return <canvas ref={canvasRef} className="term-skin-canvas" aria-hidden="true" />
}

/* ------------------------------------------------------------------ */
/* SVG / CSS ornaments                                                 */
/* ------------------------------------------------------------------ */

const GARLAND_COLORS = ['#ff6b6b', '#ffd166', '#6ee7a8', '#7dd3fc', '#f4a6d7']
const GARLAND_SWAGS = 5

const GARLAND_SWAGS_GEOMETRY = Array.from({ length: GARLAND_SWAGS }, (_, index) => {
  const x0 = (index * 1000) / GARLAND_SWAGS
  const x1 = ((index + 1) * 1000) / GARLAND_SWAGS
  return { x0, x1, mid: (x0 + x1) / 2 }
})

const GARLAND_BULBS = GARLAND_SWAGS_GEOMETRY.flatMap((swag, swagIndex) =>
  [0.18, 0.38, 0.62, 0.82].map((u, bulbIndex) => {
    const order = swagIndex * 4 + bulbIndex
    return {
      x: swag.x0 + (swag.x1 - swag.x0) * u,
      y: 6 + 144 * u * (1 - u),
      color: GARLAND_COLORS[order % GARLAND_COLORS.length],
      delay: `${(-order * 0.23).toFixed(2)}s`,
      duration: `${(1.6 + (order % 5) * 0.22).toFixed(2)}s`
    }
  })
)

function Garland() {
  return (
    <div className="term-skin-garland">
      <svg
        className="term-skin-garland-wire"
        viewBox="0 0 1000 56"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {GARLAND_SWAGS_GEOMETRY.map((swag, index) => (
          <path
            key={index}
            d={`M ${swag.x0} 6 Q ${swag.mid} 78 ${swag.x1} 6`}
            fill="none"
            stroke="#2a5f49"
            strokeWidth="1.8"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
      {GARLAND_BULBS.map((bulb, index) => (
        <span
          key={index}
          className="term-skin-bulb"
          style={
            {
              left: `${bulb.x / 10}%`,
              top: `${(bulb.y / 56) * 100}%`,
              '--bulb': bulb.color,
              '--bulb-halo': hexToRgba(bulb.color, 0.3),
              '--dur': bulb.duration,
              '--delay': bulb.delay
            } as CSSProperties
          }
        />
      ))}
    </div>
  )
}

function Lantern() {
  const rawId = useId()
  const gradientId = `lantern-body-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  return (
    <svg viewBox="0 0 120 230" aria-hidden="true">
      <defs>
        <radialGradient id={gradientId} cx="42%" cy="32%" r="78%">
          <stop offset="0%" stopColor="#ff7a55" />
          <stop offset="48%" stopColor="#dc3030" />
          <stop offset="100%" stopColor="#7f1015" />
        </radialGradient>
      </defs>
      <line x1="60" y1="0" x2="60" y2="30" stroke="#d9a441" strokeWidth="2.2" />
      <rect x="36" y="28" width="48" height="12" rx="3" fill="#d9a441" />
      <rect x="40" y="31" width="40" height="4" rx="2" fill="#f3cf7a" opacity="0.7" />
      <ellipse cx="60" cy="112" rx="45" ry="72" fill={`url(#${gradientId})`} />
      <ellipse
        cx="60"
        cy="112"
        rx="27"
        ry="72"
        fill="none"
        stroke="rgba(255, 224, 150, 0.34)"
        strokeWidth="1.6"
      />
      <ellipse
        cx="60"
        cy="112"
        rx="11"
        ry="72"
        fill="none"
        stroke="rgba(255, 224, 150, 0.26)"
        strokeWidth="1.2"
      />
      <rect x="38" y="180" width="44" height="10" rx="3" fill="#d9a441" />
      <line x1="60" y1="190" x2="60" y2="208" stroke="#e8b654" strokeWidth="2" />
      <path
        d="M52 208 L48 224 M60 208 L60 228 M68 208 L72 224"
        stroke="#e8b654"
        strokeWidth="2"
        strokeLinecap="round"
        opacity="0.85"
      />
      <text
        x="60"
        y="125"
        textAnchor="middle"
        fontSize="34"
        fill="#ffe2a0"
        opacity="0.9"
        fontFamily="'KaiTi', 'STKaiti', 'SimSun', serif"
      >
        福
      </text>
    </svg>
  )
}

function Pumpkin() {
  const rawId = useId()
  const haloId = `pumpkin-halo-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  return (
    <svg viewBox="0 0 120 112" aria-hidden="true">
      <defs>
        <radialGradient id={haloId} cx="50%" cy="55%" r="50%">
          <stop offset="0%" stopColor="#ffb347" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#ffb347" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="60" cy="64" r="56" fill={`url(#${haloId})`} />
      <ellipse cx="34" cy="68" rx="24" ry="33" fill="#1c1026" stroke="#3d2848" strokeWidth="2" />
      <ellipse cx="86" cy="68" rx="24" ry="33" fill="#1c1026" stroke="#3d2848" strokeWidth="2" />
      <ellipse cx="60" cy="66" rx="31" ry="38" fill="#201329" stroke="#463055" strokeWidth="2" />
      <path d="M56 30 C56 20 62 14 70 13 C67 19 66 24 65 31 Z" fill="#3d2848" />
      <g className="term-skin-pumpkin-face" fill="#ffb347">
        <path d="M40 58 L54 58 L47 47 Z" />
        <path d="M80 58 L66 58 L73 47 Z" />
        <path d="M57 64 L63 64 L60 70 Z" />
        <path d="M34 75 Q42 71 48 77 Q54 72 60 77 Q66 72 72 77 Q78 71 86 75 Q84 90 60 95 Q36 90 34 75 Z" />
      </g>
    </svg>
  )
}

function Bat() {
  return (
    <svg viewBox="0 0 64 32" aria-hidden="true">
      <path
        fill="currentColor"
        d="M32 15 C30 9 26 6 22 7 C23 10 23 12 20 15 C16 11 10 8 3 9 C7 13 9 17 8 23 C13 20 19 20 24 23 C27 20 30 19 32 21 C34 19 37 20 40 23 C45 20 51 20 56 23 C55 17 57 13 61 9 C54 8 48 11 44 15 C41 12 41 10 42 7 C38 6 34 9 32 15 Z"
      />
      <path fill="currentColor" d="M27 6 L25 1 L30 5 Z M37 6 L39 1 L34 5 Z" />
    </svg>
  )
}

/* ------------------------------------------------------------------ */
/* Public layer                                                        */
/* ------------------------------------------------------------------ */

export function TerminalSkinLayer({
  skin,
  motion = true,
  compact = false,
  className
}: {
  skin: ResolvedTerminalSkinId | ''
  motion?: boolean
  compact?: boolean
  className?: string
}) {
  const reducedMotion = usePrefersReducedMotion()
  if (!skin) return null
  const animate = motion && !reducedMotion

  return (
    <div
      aria-hidden="true"
      data-terminal-skin={skin}
      data-skin={skin}
      className={cn(
        'term-skin',
        compact && 'term-skin-compact',
        !animate && 'term-skin-static',
        className
      )}
    >
      <div className="term-skin-tint" />

      {skin === 'christmas' ? (
        <>
          <Garland />
          <SkinCanvas skin="christmas" animate={animate} compact={compact} />
        </>
      ) : null}

      {skin === 'spring' ? (
        <>
          <div className="term-skin-lantern term-skin-lantern-left">
            <Lantern />
          </div>
          <div className="term-skin-lantern term-skin-lantern-right">
            <Lantern />
          </div>
          <div className="term-skin-seal">福</div>
          <SkinCanvas skin="spring" animate={animate} compact={compact} />
        </>
      ) : null}

      {skin === 'midautumn' ? (
        <>
          <div className="term-skin-cloud term-skin-cloud-one" />
          <div className="term-skin-cloud term-skin-cloud-two" />
          <div className="term-skin-moon" />
          <SkinCanvas skin="midautumn" animate={animate} compact={compact} />
        </>
      ) : null}

      {skin === 'halloween' ? (
        <>
          <div className="term-skin-fog term-skin-fog-one" />
          <div className="term-skin-fog term-skin-fog-two" />
          <SkinCanvas skin="halloween" animate={animate} compact={compact} />
          {animate ? (
            <>
              <div className="term-skin-bat term-skin-bat-one">
                <Bat />
              </div>
              <div className="term-skin-bat term-skin-bat-two">
                <Bat />
              </div>
              <div className="term-skin-bat term-skin-bat-three">
                <Bat />
              </div>
            </>
          ) : null}
          <div className="term-skin-pumpkin">
            <Pumpkin />
          </div>
        </>
      ) : null}

      {skin === 'sakura' ? (
        <>
          <div className="term-skin-bokeh" />
          <SkinCanvas skin="sakura" animate={animate} compact={compact} />
        </>
      ) : null}

      {skin === 'starry' ? (
        <>
          <div className="term-skin-aurora term-skin-aurora-one" />
          <div className="term-skin-aurora term-skin-aurora-two" />
          <SkinCanvas skin="starry" animate={animate} compact={compact} />
        </>
      ) : null}
    </div>
  )
}
