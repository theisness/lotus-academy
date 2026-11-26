'use client'

import { useEffect, useRef } from 'react'
import { createClient } from '@/lib/supabase'
import { safePath } from '@/lib/safe-path'

/**
 * 从莲花导航自动登录的落点（2026-11-26）。academy 机上的小服务（/lotus-nav/callback）把参数放在 # 后面，不进服务器日志：
 * ticket＝60 秒一次性票据，POST /lotus-nav/redeem 换成会话（要带回调时发的 cookie，换个浏览器兑不了），setSession 后进 next；
 * error＝没成的原因：已登录就照常进 next，没登录进登录页带提示。
 * 成功后整页跳转：useAuth 初始化期间会忽略 SIGNED_IN，客户端路由跳过去可能还显示旧的登录状态。
 */
export default function NavLoginPage() {
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return // StrictMode 下 effect 会跑两遍，票据只能用一次
    started.current = true
    const p = new URLSearchParams(window.location.hash.slice(1))
    window.history.replaceState(null, '', '/nav-login') // 票据别留在地址栏和历史里
    const next = safePath(p.get('next'), '/bookshelf')
    const ticket = p.get('ticket')
    const supabase = createClient()
    const fallback = async (flag: string) => {
      const { data } = await supabase.auth.getSession()
      window.location.replace(data.session ? next : `/auth?nav_login=${encodeURIComponent(flag)}`)
    }
    if (!ticket) {
      void fallback(p.get('error') || 'failed')
      return
    }
    void (async () => {
      try {
        const r = await fetch('/lotus-nav/redeem', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket }),
          credentials: 'same-origin',
          cache: 'no-store',
        })
        if (!r.ok) return fallback('failed')
        const s = await r.json()
        const { error } = await supabase.auth.setSession({ access_token: s.access_token, refresh_token: s.refresh_token })
        if (error) return fallback('failed')
        window.location.replace(next)
      } catch {
        void fallback('failed')
      }
    })()
  }, [])

  return (
    <div className="flex min-h-screen items-center justify-center">
      <p className="text-zinc-400">正在从莲花导航登录…</p>
    </div>
  )
}
