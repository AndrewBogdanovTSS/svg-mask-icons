import type { VariantAxes, VariantManifest, VariantPlan, VariantSelection } from './variants'
import type { Config as SvgoConfig } from 'svgo'
import type { Document, Element } from '@xmldom/xmldom'
import { DOMImplementation, DOMParser, XMLSerializer } from '@xmldom/xmldom'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { optimize } from 'svgo'
import { DEFAULT_GROUP } from './types'
import { resolveDefaults, selectVariants, VARIANT_SEPARATOR } from './variants'

/**
 * SVGO options for each icon, shallow-merged over {@link defaultSvgoOptions}:
 * `plugins` replaces the default plugin list. `false` turns SVGO off.
 */
export type SvgoOptions = Omit<SvgoConfig, 'path' | 'datauri'> | false

/** Variants to build into one sprite. */
export interface SpriteVariants {
  /** Variant axes, each a set of named values with the attributes they set. */
  axes: VariantAxes
  /** Default value of each axis, the look of an icon without `variant`. */
  defaults: Record<string, string>
  /** Variants of every icon in the sprite. */
  all?: VariantSelection
  /** Variants of single icons, by icon name. Replaces `all` for that icon. */
  icons?: Record<string, VariantSelection>
}

export interface BuildSpriteOptions {
  /**
   * Icon folders in priority order. When two folders hold an icon with the
   * same file name, the earlier folder wins - list overrides first.
   */
  dirs: string[]
  /** Folder that keeps built sprites, one file per hash of their inputs. */
  cacheDir: string
  /** SVGO options for each icon. */
  svgo?: SvgoOptions
  /** Variants to build, as `<svg>` wrappers that reuse each icon's shapes. */
  variants?: SpriteVariants
  /**
   * Other icon sets to add to the sprite, such as the icons of small groups.
   * Their icons are addressed as `prefix` + name: `checkout/cart`.
   */
  merge?: MergedIcons[]
}

/** Icons added to another group's sprite, under a prefix. */
export interface MergedIcons {
  /** Prefix of their fragments, `checkout/` for the icons of `checkout`. */
  prefix: string
  /** Icon folders in priority order. */
  dirs: string[]
  /** Variants to build for these icons. */
  variants?: SpriteVariants
}

export interface SpriteResult {
  /** Icon names in sprite order, each usable as a `#name` fragment. */
  icons: string[]
  /** Source file of each icon, by name: the file that won over any overrides. */
  sources: Record<string, string>
  /**
   * Variants built for each icon that has any, as fragment suffixes:
   * `bold~solid` is the fragment `#cart~bold~solid`.
   */
  variants: Record<string, string[]>
  /** Absolute path of the built sprite. */
  file: string
  /** Size of the built sprite in bytes, before compression. */
  size: number
  /** `true` when the sprite was reused instead of compiled. */
  cached: boolean
  /**
   * Prefix of the icons' fragments in `file`, when the group was merged into
   * the `core` sprite: `checkout/` for the fragment `#checkout/cart`.
   */
  prefix?: string
}

interface IconEntry {
  name: string
  file: string
}

/** An icon with its id in the sprite: its name, after the prefix of a merged group. */
interface SpriteEntry extends IconEntry {
  id: string
}

/**
 * Prefix for the ids inside an icon. A fragment may contain `/`, but a class
 * name in a `<style>` may not, so a merged group's `/` becomes `__`.
 */
const innerPrefix = (id: string) => id.replaceAll('/', '__')

/**
 * SVGO's default preset, at its default precision of 3 decimal places. Lower
 * precision makes a smaller sprite but moves the shapes of detailed icons.
 */
export const defaultSvgoOptions: Exclude<SvgoOptions, false> = {
  plugins: ['preset-default'],
}

const statOf = (file: string) => fs.stat(file).then(({ mtimeMs, size }) => ({ mtimeMs, size }), () => ({ mtimeMs: 0, size: 0 }))

const readIcons = async (dir: string): Promise<IconEntry[]> =>
  (await fs.readdir(dir).catch(() => [] as string[]))
    .filter((file) => extname(file) === '.svg')
    .sort()
    .map((file) => ({ name: basename(file, '.svg'), file: join(dir, file) }))

/**
 * Lists the icons across `dirs`, keeping the first icon of each name.
 */
export const collectIcons = async (dirs: string[]): Promise<IconEntry[]> => {
  const seen = new Set<string>()

  return (await Promise.all(dirs.map((dir) => readIcons(resolve(dir))))).flat().filter(({ name }) => {
    if (seen.has(name)) return false
    seen.add(name)
    return true
  })
}

const writeAtomic = async (file: string, contents: string | Buffer) => {
  const temporaryPath = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporaryPath, contents)
    await fs.rename(temporaryPath, file)
  }
  catch (err) {
    await fs.rm(temporaryPath, { force: true }).catch(() => {})
    throw new Error(`[mask-icons] Failed to write sprite ${file}`, { cause: err })
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg'

/** Shows only the icon a fragment targets, which makes the sprite a stack sprite. */
const STACK_STYLE = ':root>svg{display:none}:root>svg:target{display:block}'

/** Root attributes that only matter to an icon as a standalone file. */
const STANDALONE_ATTRS = new Set(['width', 'height', 'x', 'y', 'id', 'version', 'baseProfile', 'xml:space', 'enable-background'])

// Warnings stay quiet; an error or fatal error stops the build.
const parser = new DOMParser({
  onError: (level, message) => {
    if (level !== 'warning') throw new Error(message)
  },
})

/**
 * Optimizes one icon with SVGO. Its ids get the icon name as a prefix, also
 * with SVGO turned off, so the gradients or clip paths of two icons can't
 * clash in the shared sprite.
 */
const optimizeIcon = async ({ id, file }: SpriteEntry, svgo: SvgoOptions) => {
  const config = svgo === false ? {} : { ...defaultSvgoOptions, ...svgo }
  try {
    return optimize(await fs.readFile(file, 'utf8'), {
      ...config,
      path: file,
      plugins: [...(config.plugins ?? []), { name: 'prefixIds', params: { prefix: innerPrefix(id), delim: '__' } }],
    }).data
  }
  catch (err) {
    throw new Error(`[mask-icons] Failed to optimize ${file}`, { cause: err })
  }
}

/** The icon's viewBox, or one made from its `width` and `height`. */
const viewBoxOf = (icon: Element, file: string) => {
  const viewBox = icon.getAttribute('viewBox')
  if (viewBox) return viewBox

  const [width, height] = ['width', 'height'].map((attr) => icon.getAttribute(attr) ?? '')
  if (!width.includes('%') && !height.includes('%') && Number.parseFloat(width) > 0 && Number.parseFloat(height) > 0) {
    return `0 0 ${Number.parseFloat(width)} ${Number.parseFloat(height)}`
  }
  throw new Error(`[mask-icons] ${file} has no viewBox, and no width and height to make one from.`)
}

/**
 * Builds the stack sprite: a `<style>` that shows only the targeted icon, and
 * each icon as an `<svg id="name" viewBox>` holding its optimized content.
 */
const compile = async (entries: SpriteEntry[], svgo: SvgoOptions, plans: Record<string, VariantPlan>, variants?: SpriteVariants) => {
  if (!entries.length) return `<svg xmlns="${SVG_NS}"/>`

  const doc = new DOMImplementation().createDocument(SVG_NS, 'svg', null)
  const root = doc.documentElement!
  const style = doc.createElementNS(SVG_NS, 'style')
  style.appendChild(doc.createTextNode(STACK_STYLE))
  root.appendChild(style)

  const optimized = await Promise.all(entries.map((entry) => optimizeIcon(entry, svgo)))
  entries.forEach(({ id, file }, i) => {
    const icon = parser.parseFromString(optimized[i], 'image/svg+xml').documentElement!
    const svg = doc.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', viewBoxOf(icon, file))
    for (const { name: attr, value } of Array.from(icon.attributes)) {
      if (attr === 'viewBox' || attr === 'xmlns' || attr.startsWith('xmlns:') || STANDALONE_ATTRS.has(attr)) continue
      svg.setAttribute(attr, value)
    }
    svg.setAttribute('id', id)
    for (const child of Array.from(icon.childNodes)) svg.appendChild(doc.importNode(child, true))
    root.appendChild(svg)
  })

  if (Object.keys(plans).length) addVariants(doc, plans, variants!)
  return new XMLSerializer().serializeToString(doc)
}

/** Id of the `<symbol>` holding the shapes of an icon with variants. */
const shapeId = (name: string) => `${name}${VARIANT_SEPARATOR}${VARIANT_SEPARATOR}shape`

/**
 * Rewrites each icon with variants into one `<symbol>` of its shapes and one
 * `<svg>` per variant that draws them with `<use>`. Shapes inherit
 * presentation attributes through `<use>`, so a variant only sets the
 * attributes its values change.
 *
 * Root attributes the selected axes control move from the shapes to the
 * wrappers, since an attribute on the shapes would win over an inherited one.
 * Attributes on single shapes stay, as deliberate exceptions.
 */
function addVariants(doc: Document, plans: Record<string, VariantPlan>, { axes, defaults }: SpriteVariants) {
  const root = doc.documentElement!
  const defs = doc.createElementNS(SVG_NS, 'defs')
  root.insertBefore(defs, root.getElementsByTagName('style')[0]?.nextSibling ?? root.firstChild)

  for (const node of Array.from(root.childNodes)) {
    const icon = node as Element
    const name = icon.nodeType === 1 && icon.tagName === 'svg' ? icon.getAttribute('id') : null
    const plan = name && plans[name]
    if (!name || !plan) continue

    const controlled = new Set(plan.axes.flatMap((axis) => Object.values(axes[axis]).flatMap((attrs) => Object.keys(attrs))))
    const authored: Record<string, string> = {}
    const symbol = doc.createElementNS(SVG_NS, 'symbol')
    for (const { name: attr, value } of Array.from(icon.attributes)) {
      if (controlled.has(attr)) authored[attr] = value
      else if (attr !== 'id') symbol.setAttribute(attr, value)
    }
    symbol.setAttribute('id', shapeId(name))
    while (icon.firstChild) symbol.appendChild(icon.firstChild)
    defs.appendChild(symbol)

    const wrapper = (suffix: string) => {
      const values = suffix ? suffix.split(VARIANT_SEPARATOR) : []
      const svg = doc.createElementNS(SVG_NS, 'svg')
      const viewBox = icon.getAttribute('viewBox')
      if (viewBox) svg.setAttribute('viewBox', viewBox)
      svg.setAttribute('id', suffix ? `${name}${VARIANT_SEPARATOR}${suffix}` : name)
      const attrs = plan.axes.map((axis) => axes[axis][values.find((value) => value in axes[axis]) ?? defaults[axis]])
      for (const [attr, value] of Object.entries(Object.assign({ ...authored }, ...attrs))) svg.setAttribute(attr, String(value))
      const use = doc.createElementNS(SVG_NS, 'use')
      use.setAttribute('href', `#${shapeId(name)}`)
      svg.appendChild(use)
      return svg
    }

    let anchor = wrapper('')
    root.replaceChild(anchor, icon)
    for (const suffix of plan.suffixes) {
      const next = wrapper(suffix)
      root.insertBefore(next, anchor.nextSibling)
      anchor = next
    }
  }
}

/** Resolves the variant selection of each icon, for the icons that have one. */
const planVariants = (icons: string[], variants?: SpriteVariants) => {
  const plans: Record<string, VariantPlan> = {}
  if (!variants) return plans

  for (const name of icons) {
    const selection = variants.icons?.[name] ?? variants.all
    if (selection) plans[name] = selectVariants(selection, variants.axes, variants.defaults, `The variants of icon "${name}"`)
  }
  return plans
}

/**
 * Builds a stack sprite from the icons in `dirs`, or reuses the one built from
 * the same icon files and options when no icon changed since.
 *
 * Each build is kept under the hash of its inputs, so switching between icon
 * sets (Nuxt layer stacks, for example) restores a sprite built before instead
 * of compiling it again.
 */
export const buildSprite = async ({ dirs, cacheDir, svgo = {}, variants, merge = [] }: BuildSpriteOptions): Promise<SpriteResult> => {
  const parts = await Promise.all([{ prefix: '', dirs, variants }, ...merge].map(async (part) => {
    const entries = await collectIcons(part.dirs)
    const plans = planVariants(entries.map(({ name }) => name), part.variants)
    return { ...part, entries, plans }
  }))
  const own = parts[0]
  const entries: SpriteEntry[] = parts.flatMap(({ prefix, entries }) => entries.map((entry) => ({ ...entry, id: `${prefix}${entry.name}` })))
  const plans: Record<string, VariantPlan> = Object.assign({}, ...parts.map(({ prefix, plans }) =>
    Object.fromEntries(Object.entries(plans).map(([name, plan]) => [`${prefix}${name}`, plan]))))
  const ids = new Set(entries.map(({ id }) => id))
  const taken = Object.entries(plans).flatMap(([id, { suffixes }]) => suffixes.map((suffix) => `${id}${VARIANT_SEPARATOR}${suffix}`)).find((id) => ids.has(id))
  if (taken) throw new Error(`[mask-icons] The variant "${taken}" has the name of an icon. Rename the icon.`)
  const clash = entries.find(({ id }, i) => entries.findIndex((other) => innerPrefix(other.id) === innerPrefix(id)) !== i)
  if (clash) throw new Error(`[mask-icons] The icon "${clash.id}" clashes with another icon of the sprite in the ids it prefixes. Rename one of them.`)

  const variantsOf = ({ plans, variants }: typeof own) => Object.keys(plans).length ? { plans, axes: variants!.axes, defaults: variants!.defaults } : undefined
  const hash = createHash('sha256')
    .update(JSON.stringify({
      files: own.entries.map(({ file }) => file),
      svgo,
      variants: variantsOf(own),
      merge: merge.length ? parts.slice(1).map((part) => ({ prefix: part.prefix, files: part.entries.map(({ file }) => file), variants: variantsOf(part) })) : undefined,
    }))
    .digest('hex')
    .slice(0, 16)
  const file = join(resolve(cacheDir), `${hash}.svg`)
  const [built, ...iconStats] = await Promise.all([statOf(file), ...entries.map(({ file }) => statOf(file))])
  const cached = built.mtimeMs > Math.max(0, ...iconStats.map(({ mtimeMs }) => mtimeMs))
  let size = built.size

  if (!cached) {
    const contents = await compile(entries, svgo, plans, parts.find((part) => Object.keys(part.plans).length)?.variants)

    await fs.mkdir(resolve(cacheDir), { recursive: true })
    await writeAtomic(file, contents)
    size = Buffer.byteLength(contents)
  }

  const suffixes = Object.fromEntries(Object.entries(own.plans)
    .map(([name, plan]) => [name, plan.suffixes] as const)
    .filter(([, list]) => list.length))

  return { icons: own.entries.map(({ name }) => name), sources: Object.fromEntries(own.entries.map(({ name, file }) => [name, file])), variants: suffixes, file, size, cached }
}

/** One sprite per icon group, by group name, `core` first. */
export type SpriteGroups = Record<string, SpriteResult>

/** Size above which a sprite gets a warning, unless `warnMaxSize` says otherwise: 100 kB. */
export const DEFAULT_WARN_MAX_SIZE = 100_000

/** A size in bytes as `850 B` or `12.3 kB`. */
export const formatSize = (bytes: number) => bytes < 1000 ? `${bytes} B` : `${Number((bytes / 1000).toFixed(1))} kB`

/**
 * Warnings for the sprites larger than their limit: the group's own
 * `warnMaxSize`, or else `warnMaxSize`. `false` turns a limit off. A group
 * merged into the `core` sprite has no sprite of its own: `core` is checked.
 */
export const sizeWarnings = (
  groups: SpriteGroups,
  warnMaxSize: number | false = DEFAULT_WARN_MAX_SIZE,
  groupOptions: Record<string, { warnMaxSize?: number | false }> = {},
) => Object.entries(groups).flatMap(([group, { size, prefix }]) => {
  if (prefix) return []
  const limit = groupOptions[group]?.warnMaxSize ?? warnMaxSize
  if (limit === false || size <= limit) return []
  return [`[mask-icons] The sprite of group "${group}" is ${formatSize(size)}, more than \`warnMaxSize\` (${formatSize(limit)}). `
    + 'A page that shows one of its icons downloads all of it: move the icons few pages show into a group of their own, or raise `warnMaxSize`.']
})

const readSubfolders = async (dir: string) =>
  (await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)

export interface BuildSpritesOptions extends Omit<BuildSpriteOptions, 'variants'> {
  /** Variant axes, each a set of named values with the attributes they set. */
  variants?: VariantAxes
  /** Default value of each axis. The first value of an axis by default. */
  defaultVariant?: Record<string, string>
  /**
   * Settings per group, by group name: the variants of every icon of the
   * group, and the group's own `minSize`.
   */
  groups?: Record<string, { variants?: VariantSelection, minSize?: number }>
  /**
   * Size in bytes, before compression, below which a group's sprite is merged
   * into the `core` sprite, saving a request. A group's `minSize` overrides
   * it. `0` merges nothing.
   * @default 0
   */
  minSize?: number
  /**
   * Variants for single icons, by path in the icon folder: `arrow` for a
   * `core` icon, `checkout/cart` for one in a group. Replaces the group's.
   */
  icons?: Record<string, { variants?: VariantSelection }>
  /** Reports a config problem that does not stop the build. */
  warn?: (message: string) => void
}

const iconKey = (group: string, name: string) => group === DEFAULT_GROUP ? name : `${group}/${name}`

/**
 * Builds one sprite per icon group, so icons a page does not show stay out of
 * the sprite it downloads. The icons at the top of each folder form the `core`
 * group, and each subfolder is a group named after it: `checkout/cart.svg` is
 * the icon `cart` of the group `checkout`.
 *
 * Overrides work per group: an earlier folder's `checkout/cart.svg` replaces a
 * later folder's. A `core/` subfolder adds to the `core` group.
 */
export const buildSprites = async (options: BuildSpritesOptions): Promise<SpriteGroups> => {
  const { dirs, variants: axes, defaultVariant, groups: groupOptions = {}, icons: iconOptions = {}, minSize = 0, warn = console.warn, ...spriteOptions } = options
  const defaults = axes ? resolveDefaults(axes, defaultVariant) : {}

  const iconSelections: Record<string, Record<string, VariantSelection>> = {}
  for (const [key, { variants: selection }] of Object.entries(iconOptions)) {
    if (!selection) continue
    const slash = key.indexOf('/')
    const [group, name] = slash < 0 ? [DEFAULT_GROUP, key] : [key.slice(0, slash), key.slice(slash + 1)]
    ;(iconSelections[group] ??= {})[name] = selection
  }
  if (!axes && (Object.keys(iconSelections).length || Object.values(groupOptions).some(({ variants }) => variants))) {
    throw new Error('[mask-icons] Icons or groups select variants, but `variants` defines no axes.')
  }

  const roots = dirs.map((dir) => resolve(dir))
  const found = new Set((await Promise.all(roots.map(readSubfolders))).flat())
  found.delete(DEFAULT_GROUP)
  const groups = [DEFAULT_GROUP, ...[...found].sort()]
  const inputOf = (group: string) => {
    const all = groupOptions[group]?.variants
    const icons = iconSelections[group]
    return {
      dirs: roots.flatMap((dir) => group === DEFAULT_GROUP ? [dir, join(dir, DEFAULT_GROUP)] : [join(dir, group)]),
      variants: axes && (all || icons) ? { axes, defaults, all, icons } : undefined,
    }
  }
  const results = await Promise.all(groups.map((group) => buildSprite({ ...spriteOptions, ...inputOf(group) })))
  const built: SpriteGroups = Object.fromEntries(groups.map((group, i) => [group, results[i]]))

  // A group too small to be worth a request of its own joins the `core`
  // sprite, its icons under the prefix `group/`. No file name contains `/`,
  // so they can't clash with the icons of `core`.
  const merged = groups.filter((group) => group !== DEFAULT_GROUP && built[group].icons.length && built[group].size < (groupOptions[group]?.minSize ?? minSize))
  if (merged.length) {
    const core = await buildSprite({ ...spriteOptions, ...inputOf(DEFAULT_GROUP), merge: merged.map((group) => ({ prefix: `${group}/`, ...inputOf(group) })) })
    built[DEFAULT_GROUP] = core
    for (const group of merged) built[group] = { ...built[group], file: core.file, size: core.size, cached: core.cached, prefix: `${group}/` }
  }

  for (const [group, icons] of Object.entries(iconSelections)) {
    for (const name of Object.keys(icons)) {
      if (!built[group]?.icons.includes(name)) warn(`[mask-icons] \`icons\` sets variants for "${iconKey(group, name)}", which is no icon.`)
    }
  }

  return built
}

/**
 * What the app needs to address the variants of the built sprites, or `null`
 * without variants.
 */
export const variantManifest = (groups: SpriteGroups, axes?: VariantAxes, defaultVariant?: Record<string, string>): VariantManifest | null => {
  if (!axes) return null

  return {
    axes: Object.fromEntries(Object.entries(axes).map(([axis, values]) => [axis, Object.keys(values)])),
    defaults: resolveDefaults(axes, defaultVariant),
    icons: Object.fromEntries(Object.entries(groups).filter(([, { variants }]) => Object.keys(variants).length).map(([group, { variants }]) => [group, variants])),
  }
}
