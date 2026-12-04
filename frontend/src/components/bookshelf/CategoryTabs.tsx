'use client'

import { useRef, useEffect } from 'react'
import { motion } from 'framer-motion'
import type { CategoryTabsProps } from '@/types/components'

/**
 * CategoryTabs — 栏目标签页切换
 *
 * 水平可滚动标签栏，使用 Framer Motion layoutId 实现
 * 活动指示器的平滑滑动动画（Spring 物理）。
 * 包含"全部"作为第一个标签（id: null）。
 * 子栏目（parent_id 非空）不进第一行；选中有子栏目的顶级栏目时第二行列出子栏目，
 * 第二行的"全部"就是父栏目本身（父栏目显示自己和所有子栏目的书）。
 */

const springTransition = {
  type: 'spring' as const,
  stiffness: 100,
  damping: 20,
}

export function CategoryTabs({ categories, activeId, onSelect }: CategoryTabsProps) {
  // 顶级栏目一行；选中的顶级栏目有子栏目时，下面再出一行子栏目
  const topLevel = categories.filter((c) => !c.parent_id)
  const active = categories.find((c) => c.id === activeId) ?? null
  const activeTopId = active ? (active.parent_id ?? active.id) : null
  const children = activeTopId
    ? categories.filter((c) => c.parent_id === activeTopId)
    : []

  return (
    <div className="flex flex-col gap-1">
      <TabRow
        ariaLabel="书籍栏目"
        indicatorId="category-tab-indicator"
        tabs={[
          { id: null, name: '全部' },
          ...topLevel.map((c) => ({ id: c.id as string | null, name: c.name })),
        ]}
        activeId={activeTopId}
        onSelect={onSelect}
      />
      {children.length > 0 && (
        <TabRow
          ariaLabel="子栏目"
          indicatorId="subcategory-tab-indicator"
          small
          tabs={[
            { id: activeTopId, name: '全部' },
            ...children.map((c) => ({ id: c.id as string | null, name: c.name })),
          ]}
          activeId={activeId}
          onSelect={onSelect}
        />
      )}
    </div>
  )
}

interface TabRowProps {
  ariaLabel: string
  indicatorId: string
  tabs: { id: string | null; name: string }[]
  activeId: string | null
  onSelect: (id: string) => void
  small?: boolean
}

function TabRow({ ariaLabel, indicatorId, tabs, activeId, onSelect, small }: TabRowProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLButtonElement>(null)

  // Scroll active tab into view when it changes
  useEffect(() => {
    if (activeRef.current && scrollRef.current) {
      const container = scrollRef.current
      const tab = activeRef.current
      const containerRect = container.getBoundingClientRect()
      const tabRect = tab.getBoundingClientRect()

      if (tabRect.left < containerRect.left || tabRect.right > containerRect.right) {
        tab.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
      }
    }
  }, [activeId])

  return (
    <div
      ref={scrollRef}
      className={`flex gap-1 overflow-x-auto scrollbar-none pb-1 ${small ? 'pl-2' : ''}`}
      role="tablist"
      aria-label={ariaLabel}
    >
      {tabs.map((tab) => {
        const isActive = tab.id === activeId
        return (
          <button
            key={`${indicatorId}:${tab.id ?? '__all__'}`}
            ref={isActive ? activeRef : undefined}
            role="tab"
            aria-selected={isActive}
            onClick={() => onSelect(tab.id as string)}
            className={`relative shrink-0 rounded-lg font-medium
              transition-colors active:scale-[0.98]
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]
              ${small ? 'px-3 py-1.5 text-xs' : 'px-4 py-2 text-sm'}`}
            style={{
              color: isActive
                ? 'var(--color-text)'
                : 'var(--color-text-muted)',
            }}
          >
            {isActive && (
              <motion.span
                layoutId={indicatorId}
                className="absolute inset-0 rounded-lg bg-[var(--color-surface)] shadow-sm border border-[var(--color-border-subtle)]"
                transition={springTransition}
                style={{ zIndex: 0 }}
              />
            )}
            <span className="relative z-10">{tab.name}</span>
          </button>
        )
      })}
    </div>
  )
}
