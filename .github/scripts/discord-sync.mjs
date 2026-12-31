#!/usr/bin/env node
// Pulls the latest development updates from hardgraftuk.co.uk and posts them to
// the Discord server, with the article text and its screenshots.
//
//   node discord-sync.mjs --dry-run   show what would be posted (no token needed)
//   node discord-sync.mjs             post anything new
//
// Reads the site's own news data live (https://www.hardgraftuk.co.uk/js/data/content.js).
// Safe to run as often as you like: an article already in its channel is skipped.
//
// Articles go to a channel by category:
//   Music release -> #calilabs-fm, Cartoons -> #dopetv, everything else -> #dev-updates.
// Set UPDATE_CATEGORIES to limit which categories are synced.

import { Client, GatewayIntentBits, EmbedBuilder, ChannelType } from 'discord.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const DRY_RUN = process.argv.includes('--dry-run');
const ALL_CATEGORIES = process.argv.includes('--all');
const BASE = 'https://www.hardgraftuk.co.uk';
const AMBER = 0xe8a33d;
const DEFAULT_CHANNEL = process.env.UPDATE_CHANNEL || 'dev-updates';
const CHANNEL_BY_CATEGORY = {
  'Music release': 'calilabs-fm',
  Cartoons: 'dopetv',
};
function channelNameFor(a) {
  return CHANNEL_BY_CATEGORY[a.category] || DEFAULT_CHANNEL;
}
const CATEGORIES = ALL_CATEGORIES
  ? null
  : (process.env.UPDATE_CATEGORIES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
const MAX_SHOTS = 10;

// The set price is £29.99. The site may still show the old price in older text,
// so make sure the Discord copy always has the right one.
function fixPrice(text) {
  return String(text ?? '').replaceAll('£9.99', '£29.99');
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function fail(message) {
  console.error(`\nERROR: ${message}`);
  process.exit(1);
}

// --- Load the site's news data live -----------------------------------------

async function fetchText(path) {
  const res = await fetch(BASE + path, { headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
  return res.text();
}

async function loadArticles() {
  const dir = join(tmpdir(), 'hg-updates');
  mkdirSync(dir, { recursive: true });
  const stamp = `${Date.now()}-${process.pid}`;

  const town3d = await fetchText('/js/data/town3d.js');
  const townFile = join(dir, `town3d-${stamp}.mjs`);
  writeFileSync(townFile, town3d);

  let content = await fetchText('/js/data/content.js');
  // Point the module's relative import at the downloaded copy
  content = content.replaceAll("from './town3d.js'", `from '${pathToFileURL(townFile).href}'`);
  const contentFile = join(dir, `content-${stamp}.mjs`);
  writeFileSync(contentFile, content);

  const mod = await import(pathToFileURL(contentFile).href);
  if (!Array.isArray(mod.ARTICLES)) throw new Error('Could not find ARTICLES in the site data');
  return mod.ARTICLES;
}

function selectArticles(articles) {
  return articles
    .filter((a) => !CATEGORIES || CATEGORIES.length === 0 || CATEGORIES.includes(a.category))
    .sort((a, b) => String(a.date).localeCompare(String(b.date))); // oldest first
}

function dateText(date) {
  const d = new Date(`${date}T12:00:00Z`);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

// --- Images -----------------------------------------------------------------

async function fetchImage(src) {
  const url = /^https?:\/\//i.test(src) ? src : BASE + src;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const type = res.headers.get('content-type') || '';
  if (!type.startsWith('image/')) throw new Error(`not an image (${type}): ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 9 * 1024 * 1024) throw new Error(`image over 9 MB: ${url}`);
  return buf;
}

function extOf(src) {
  const m = /\.([a-z0-9]+)(?:\?|$)/i.exec(String(src));
  return m ? m[1].toLowerCase() : 'webp';
}

function screenshotsFor(a) {
  const shots = [];
  if (a.gallery?.length) {
    for (const g of a.gallery.slice(0, MAX_SHOTS)) {
      shots.push({ src: g.src, caption: fixPrice(g.caption || g.alt || '') });
    }
  } else if (a.photos?.sets?.length) {
    // One picture from each set, so the gallery covers the whole article
    for (const set of a.photos.sets.slice(0, MAX_SHOTS)) {
      const s = set.shots?.[0];
      if (s) shots.push({ src: s.src, caption: fixPrice(s.caption ? `${set.name}: ${s.caption}` : set.name) });
    }
  }
  return shots;
}

function articleUrl(a) {
  return `${BASE}/news/${a.slug}`;
}

function mainEmbed(a, heroName) {
  const body = fixPrice((a.body || []).join('\n\n'));
  let description = `**${fixPrice(a.summary)}**\n\n${body}`;
  if (description.length > 4000) description = `${description.slice(0, 3990).trimEnd()}…`;
  const embed = new EmbedBuilder()
    .setColor(AMBER)
    .setTitle(a.title)
    .setURL(articleUrl(a))
    .setDescription(description)
    .setFooter({ text: `${a.category} · ${dateText(a.date)} · hardgraftuk.co.uk` });
  if (heroName) embed.setImage(`attachment://${heroName}`);
  return embed;
}

// --- Main -------------------------------------------------------------------

async function postArticle(channel, a) {
  await channel.sendTyping().catch(() => {});
  const url = articleUrl(a);

  // Main post: the words and the hero picture
  const files = [];
  let heroName = null;
  try {
    const buf = await fetchImage(a.image);
    heroName = `hero-${a.slug}.${extOf(a.image)}`;
    files.push({ attachment: buf, name: heroName, description: a.title.slice(0, 1000) });
  } catch (err) {
    log(`  ! hero image skipped for ${a.slug}: ${err.message}`);
  }
  await channel.send({ embeds: [mainEmbed(a, heroName)], files });
  log(`  + posted "${a.title}"`);

  // Screenshots: a second post with up to 10 pictures from the article
  const shots = screenshotsFor(a);
  if (shots.length === 0) return;
  const embeds = [];
  const shotFiles = [];
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    try {
      const buf = await fetchImage(s.src);
      const name = `shot-${i + 1}.${extOf(s.src)}`;
      shotFiles.push({
        attachment: buf,
        name,
        description: (s.caption || a.title).slice(0, 1000),
      });
      const e = new EmbedBuilder().setColor(AMBER).setImage(`attachment://${name}`);
      if (s.caption) e.setDescription(s.caption.slice(0, 500));
      embeds.push(e);
    } catch (err) {
      log(`  ! screenshot skipped for ${a.slug}: ${err.message}`);
    }
  }
  if (embeds.length > 0) {
    await channel.send({
      content: `**${a.title}** — screenshots from the site: ${url}`,
      embeds,
      files: shotFiles,
    });
    log(`  + posted ${embeds.length} screenshots for "${a.title}"`);
  }
}

async function main() {
  log('Fetching the news from hardgraftuk.co.uk ...');
  const all = await loadArticles();
  const list = selectArticles(all);

  if (DRY_RUN) {
    log(`Articles on the site: ${all.length}`);
    log(`Categories to sync: ${CATEGORIES && CATEGORIES.length ? CATEGORIES.join(', ') : '(all)'}`);
    log(`Articles matching: ${list.length}\n`);
    for (const a of list) {
      const shots = screenshotsFor(a);
      console.log(`  ${a.date} | ${a.category} | -> #${channelNameFor(a)} | ${a.title}`);
      console.log(`      hero: ${a.image}`);
      if (shots.length) console.log(`      screenshots: ${shots.length} (${shots[0].caption || shots[0].src})`);
    }
    console.log('\nDry run only. Run without --dry-run to post to Discord.');
    return;
  }

  if (!process.env.DISCORD_TOKEN) {
    fail('Missing DISCORD_TOKEN. Add it as a repository secret named DISCORD_TOKEN (Settings -> Secrets and variables -> Actions).');
  }

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  try {
    await client.login(process.env.DISCORD_TOKEN);
    const guilds = await client.guilds.fetch();
    if (guilds.size === 0) fail('The bot is not in any server.');
    const guild = await client.guilds.fetch(guilds.first().id);
    await guild.channels.fetch().catch(() => {});
    const channel = guild.channels.cache.find(
      (c) => c.name === DEFAULT_CHANNEL && c.type === ChannelType.GuildText,
    );
    if (!channel) fail(`Channel #${DEFAULT_CHANNEL} not found.`);

    // Which articles are already posted, checked in each channel we may post to
    const channelNames = [...new Set(list.map((a) => channelNameFor(a)))].filter((n) => n !== DEFAULT_CHANNEL);
    const channels = new Map([[DEFAULT_CHANNEL, channel]]);
    const postedIn = new Map();
    for (const name of channelNames) {
      const c = guild.channels.cache.find((x) => x.name === name && x.type === ChannelType.GuildText);
      if (!c) {
        log(`! channel #${name} not found, articles for it will go to #${DEFAULT_CHANNEL}`);
        continue;
      }
      channels.set(name, c);
    }
    async function postedSet(c) {
      if (postedIn.has(c.id)) return postedIn.get(c.id);
      const existing = await c.messages.fetch({ limit: 100 });
      const slugs = new Set();
      for (const m of existing.values()) {
        for (const e of m.embeds) {
          const match = /\/news\/([a-z0-9-]+)\/?$/i.exec(e.url || '');
          if (match) slugs.add(match[1]);
        }
      }
      postedIn.set(c.id, slugs);
      return slugs;
    }
    log(`Server: ${guild.name} | channels: ${[...channels.keys()].map((n) => '#' + n).join(', ')}`);

    let newCount = 0;
    let failed = 0;
    for (const a of list) {
      const wantName = channelNameFor(a);
      const target = channels.get(wantName) || channel;
      const posted = await postedSet(target);
      if (posted.has(a.slug)) {
        log(`= skip "${a.title}" (already in #${target.name})`);
        continue;
      }
      log(`- posting "${a.title}" to #${target.name}`);
      try {
        await postArticle(target, a);
        posted.add(a.slug);
        newCount += 1;
      } catch (err) {
        failed += 1;
        log(`! failed "${a.title}": ${err.message}`);
      }
    }
    log(`Done. New articles posted: ${newCount}, failed: ${failed}.`);
    if (failed > 0) process.exitCode = 2;
  } finally {
    await client.destroy().catch(() => {});
  }
}

main().catch((err) => {
  console.error(`\nFailed: ${err.message}`);
  process.exit(1);
});
