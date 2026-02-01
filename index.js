import 'dotenv/config'
import fetch from 'node-fetch'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} from 'discord.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const CONFIG_FILE = path.join(__dirname, 'config.json')

// Load or initialize config
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    }
  } catch (err) {
    console.error('Failed to load config:', err.message)
  }
  return { channelId: process.env.DISCORD_CHANNEL_ID || null }
}

function saveConfig(config) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2))
  } catch (err) {
    console.error('Failed to save config:', err.message)
  }
}

let config = loadConfig()

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
})

let lastSeenKey = null
let lastCallCache = null // untuk command !last

const SUPABASE_FUNCTION_URL = process.env.SUPABASE_FUNCTION_URL
const SUPABASE_API_KEY = process.env.SUPABASE_API_KEY

async function callSolbix(endpoint, body = {}) {
  const res = await fetch(SUPABASE_FUNCTION_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_API_KEY,
      'Authorization': `Bearer ${SUPABASE_API_KEY}`,
    },
    body: JSON.stringify({ endpoint, ...body }),
  })

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Supabase error ${res.status}: ${text}`)
  }

  return res.json()
}

const COINGECKO_PROXY_URL = 'https://jbtrntemjrntqferkqjl.supabase.co/functions/v1/coingecko-proxy'

async function callCoingecko(endpoint, params = {}) {
  const res = await fetch(COINGECKO_PROXY_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_API_KEY,
      'Authorization': `Bearer ${SUPABASE_API_KEY}`,
    },
    body: JSON.stringify({ endpoint, params }),
  })

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Coingecko proxy error ${res.status}: ${text}`)
  }

  return res.json()
}

// Fetch token image from DexScreener API
async function getTokenImage(mintAddress) {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mintAddress}`)
    if (!res.ok) return null
    const data = await res.json()
    // DexScreener returns pairs, get imageUrl from first pair's info
    if (data.pairs && data.pairs.length > 0 && data.pairs[0].info?.imageUrl) {
      return data.pairs[0].info.imageUrl
    }
    return null
  } catch {
    return null
  }
}

function buildCallEmbed(call) {
  const dexscreenerUrl = `https://dexscreener.com/solana/${call.tokenAddress}`

  return new EmbedBuilder()
    .setTitle(`🚨 Call: ${call.symbol}`)
    .setURL(dexscreenerUrl)
    .setDescription(`**${call.name}**`)
    .setThumbnail(call.image)
    .addFields(
      { name: 'Caller', value: call.caller?.username || 'N/A', inline: true },
      { name: 'Source', value: call.source || 'N/A', inline: true },
      { name: 'Called At', value: new Date(call.calledAt).toLocaleString(), inline: true },

      { name: 'Current MC', value: `$${Number(call.currentMC).toLocaleString()}`, inline: true },

      { name: 'xGain', value: `${call.xGain || 'N/A'}x`, inline: true },
      { name: 'Symbol', value: call.symbol || 'N/A', inline: true },
      {
        name: 'Token',
        value: `\`${call.tokenAddress}\``,
        inline: true,
      },
    )
    .setFooter({ text: 'Solbix Call Monitor' })
    .setTimestamp(new Date(call.calledAt))
}

function buildLinkButtons(call) {
  const solscanUrl = `https://solscan.io/token/${call.tokenAddress}`
  const dexscreenerUrl = `https://dexscreener.com/solana/${call.tokenAddress}`

  const solscanBtn = new ButtonBuilder()
    .setLabel('Solscan')
    .setStyle(ButtonStyle.Link)
    .setURL(solscanUrl)

  const dexscreenerBtn = new ButtonBuilder()
    .setLabel('Dexscreener')
    .setStyle(ButtonStyle.Link)
    .setURL(dexscreenerUrl)

  return new ActionRowBuilder().addComponents(solscanBtn, dexscreenerBtn)
}

async function sendCallToDiscord(call, label = '') {
  if (!config.channelId) {
    console.log('No channel set. Use !setchannel to set a channel.')
    return
  }
  
  const embed = buildCallEmbed(call)
  const buttons = buildLinkButtons(call)
  const channel = await client.channels.fetch(config.channelId)

  await channel.send({
    content: label ? `**${label}**` : undefined,
    embeds: [embed],
    components: [buttons],
  })
}

async function checkLatestCalls(isStartup = false) {
  try {
    const res = await callSolbix('/api/calls/latest')
    if (!res.success) return

    const calls = res.data || []
    if (!calls.length) return

    const newest = calls[0]
    const key = `${newest.tokenAddress}:${newest.calledAt}`

    lastCallCache = newest

    // === STARTUP: LANGSUNG KIRIM ===
    if (!lastSeenKey && isStartup) {
      lastSeenKey = key
      console.log('Startup lastSeenKey:', key)

      await sendCallToDiscord(newest, '🟢 Latest Call (Bot Started)')
      return
    }

    // init tanpa kirim (kalau bukan startup)
    if (!lastSeenKey) {
      lastSeenKey = key
      console.log('Initialized lastSeenKey:', key)
      return
    }

    // === NEW CALL DETECTED ===
    if (key !== lastSeenKey) {
      lastSeenKey = key

      await sendCallToDiscord(newest, '🚨 New Call Detected')
      console.log('🚨 New call pushed:', key)
    }
  } catch (err) {
    console.error('checkLatestCalls error:', err.message)
  }
}

//
// COMMAND: !setchannel, !last, !listlast, !trend
//
client.on('messageCreate', async (message) => {
  if (message.author.bot) return

  const content = message.content.trim()

  // --- !setchannel ---
  if (content === '!setchannel') {
    config.channelId = message.channel.id
    saveConfig(config)
    await message.reply('✅ This channel has been set for call alerts.')
    console.log(`Channel set to: ${message.channel.id}`)
    return
  }

  // --- !command / !help / !about ---
  if (content === '!command' || content === '!help' || content === '!about') {
    const helpEmbed = new EmbedBuilder()
      .setTitle('🤖 Sinyal Telkomsel - Commands')
      .setDescription('Bot Sinyal Telkomsel')
      .setColor(0x5865F2)
      .addFields(
        { name: '`!last`', value: 'Lihat call terakhir dari Solbix', inline: false },
        { name: '`!listlast`', value: 'List 5 call terakhir', inline: false },
        { name: '`!trend <m5|h1|h6|h24>`', value: 'Lihat trending Pump.fun berdasarkan timeframe', inline: false }
      )
      .setFooter({ text: 'Sinyal Telkomsel Bot v1.0' })
      .setTimestamp()
    
    await message.reply({ embeds: [helpEmbed] })
    return
  }

  // --- !last ---
  if (content === '!last') {
    try {
      if (!lastCallCache) {
        const res = await callSolbix('/api/calls/latest')
        if (res.success && res.data?.length) {
          lastCallCache = res.data[0]
        }
      }

      if (!lastCallCache) {
        await message.reply('❌ No call data available.')
        return
      }

      const embed = buildCallEmbed(lastCallCache)
      const buttons = buildLinkButtons(lastCallCache)

      await message.reply({
        content: '🕒 **Last Call**',
        embeds: [embed],
        components: [buttons],
      })
    } catch (err) {
      console.error('!last error:', err.message)
      await message.reply('❌ Failed to fetch last call.')
    }
    return
  }

  // --- !listlast ---
  if (content === '!listlast') {
    try {
      const msg = await message.reply('🔄 Fetching recent calls...')
      
      const res = await callSolbix('/api/calls/latest')
      if (!res.success || !res.data?.length) {
        await msg.edit('❌ No call data available.')
        return
      }

      const calls = res.data.slice(0, 5) // Top 5 recent calls
      const embeds = []

      // Helper to format age
      function formatAge(dateString) {
        if (!dateString) return 'N/A'
        const created = new Date(dateString)
        const now = new Date()
        const diffMs = now - created
        const diffHours = Math.floor(diffMs / (1000 * 60 * 60))
        const diffDays = Math.floor(diffHours / 24)
        if (diffDays > 0) return `${diffDays}d ${diffHours % 24}h`
        if (diffHours > 0) return `${diffHours}h`
        const diffMins = Math.floor(diffMs / (1000 * 60))
        return `${diffMins}m`
      }

      // Helper to format market cap
      function formatMcap(value) {
        if (!value) return 'N/A'
        const num = parseFloat(value)
        if (num >= 1_000_000) return `$${(num / 1_000_000).toFixed(2)}M`
        if (num >= 1_000) return `$${(num / 1_000).toFixed(1)}K`
        return `$${num.toFixed(0)}`
      }

      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]
        const name = call.name || call.symbol || 'Unknown'
        const mcap = formatMcap(call.currentMC)
        const age = formatAge(call.calledAt)
        const xGain = call.xGain ? `🚀 ${call.xGain}x` : ''
        const caller = call.caller?.username || 'N/A'

        // Fetch image from DexScreener
        let imageUrl = call.image // Use existing image if available
        if (!imageUrl && call.tokenAddress) {
          imageUrl = await getTokenImage(call.tokenAddress)
        }

        const dexscreenerUrl = `https://dexscreener.com/solana/${call.tokenAddress}`
        const embed = new EmbedBuilder()
          .setTitle(`${i + 1}. ${name} ${call.symbol || ''}`)
          .setURL(dexscreenerUrl)
          .setDescription(
            `👤 Caller: **${caller}**\n` +
            `📊 MC: ${mcap} | ⏰ Age: ${age} ${xGain}\n` +
            `\`${call.tokenAddress}\``
          )
          .setColor(i === 0 ? 0x5865F2 : 0x3498DB) // Blurple for #1, blue for others
        
        if (imageUrl) {
          embed.setThumbnail(imageUrl)
        }
        
        embeds.push(embed)
      }

      // Add header embed
      const headerEmbed = new EmbedBuilder()
        .setTitle('📋 Recent Calls (Solbix)')
        .setColor(0x5865F2)
        .setFooter({ text: 'Sinyal Telkomsel • Top 5' })
        .setTimestamp()

      await msg.edit({ content: '', embeds: [headerEmbed, ...embeds] })

    } catch (err) {
      console.error('!listlast error:', err.message)
      await message.reply('❌ Failed to fetch recent calls.')
    }
    return
  }

  // --- !trend <m5|h1|h6|h24> ---
  if (content.startsWith('!trend')) {
    const args = content.split(' ')
    const timeframe = args[1]?.toLowerCase()

    const validTimeframes = {
      'm5': 'm5_trending',
      'h1': 'h1_trending',
      'h6': 'h6_trending',
      'h24': 'h24_trending' 
    }

    if (!timeframe || !validTimeframes[timeframe]) {
      await message.reply('⚠️ Usage: `!trend <m5|h1|h6|h24>`\nExample: `!trend h1`')
      return
    }

    try {
      const msg = await message.reply('🔄 Fetching trending pools...')
      
      const sortParam = validTimeframes[timeframe]
      const res = await callCoingecko('onchain/categories/pump-fun/pools', {
          sort: sortParam,
          include: 'base_token',
          page: '1'
      })

      // Handle response structure based on screenshot
      const pools = res.data || []
      
      if (!pools.length) {
        await msg.edit('❌ No trending data found.')
        return
      }

      // Format List
      let description = ''
      // Limit to top 5 for cleaner display with more info
      const topPools = pools.slice(0, 5)

      // Helper to format age
      function formatAge(dateString) {
        if (!dateString) return 'N/A'
        const created = new Date(dateString)
        const now = new Date()
        const diffMs = now - created
        const diffHours = Math.floor(diffMs / (1000 * 60 * 60))
        const diffDays = Math.floor(diffHours / 24)
        if (diffDays > 0) return `${diffDays}d ${diffHours % 24}h`
        if (diffHours > 0) return `${diffHours}h`
        const diffMins = Math.floor(diffMs / (1000 * 60))
        return `${diffMins}m`
      }

      // Helper to format market cap
      function formatMcap(value) {
        if (!value) return 'N/A'
        const num = parseFloat(value)
        if (num >= 1_000_000) return `$${(num / 1_000_000).toFixed(2)}M`
        if (num >= 1_000) return `$${(num / 1_000).toFixed(1)}K`
        return `$${num.toFixed(0)}`
      }

      // Build embeds with images
      const embeds = []
      
      for (let i = 0; i < topPools.length; i++) {
        const pool = topPools[i]
        const attr = pool.attributes
        const name = attr.name || 'Unknown'
        const price = attr.base_token_price_usd ? `$${parseFloat(attr.base_token_price_usd).toFixed(6)}` : 'N/A'
        
        // Market Cap
        const mcap = formatMcap(attr.fdv_usd || attr.market_cap_usd)
        
        // Age
        const age = formatAge(attr.pool_created_at)
        
        // CA from relationship
        let ca = 'N/A'
        if (pool.relationships?.base_token?.data?.id) {
            ca = pool.relationships.base_token.data.id.replace('solana_', '')
        } else if (attr.address) {
            ca = attr.address
        }

        // Price change
        let change = 'N/A'
        if (attr.price_change_percentage && attr.price_change_percentage[timeframe]) {
            const val = parseFloat(attr.price_change_percentage[timeframe])
            const emoji = val >= 0 ? '🟢' : '🔴'
            change = `${emoji} ${val.toFixed(2)}%`
        }

        // Fetch image from DexScreener
        let imageUrl = null
        if (ca !== 'N/A') {
          imageUrl = await getTokenImage(ca)
        }

        const dexscreenerUrl = `https://dexscreener.com/solana/${ca}`
        const embed = new EmbedBuilder()
          .setTitle(`${i + 1}. ${name}`)
          .setURL(dexscreenerUrl)
          .setDescription(`💰 ${price} | ${change}\n📊 MC: ${mcap} | ⏰ Age: ${age}\n\`${ca}\``)
          .setColor(i === 0 ? 0xFFD700 : 0xFF6B35) // Gold for #1, orange for others
        
        if (imageUrl) {
          embed.setThumbnail(imageUrl)
        }
        
        embeds.push(embed)
      }

      // Add header embed
      const headerEmbed = new EmbedBuilder()
        .setTitle(`🔥 Trending ${timeframe.toUpperCase()} (Pump.fun)`)
        .setColor(0xFF6B35)
        .setFooter({ text: 'Sinyal Telkomsel • Top 5' })
        .setTimestamp()

      await msg.edit({ content: '', embeds: [headerEmbed, ...embeds] })

    } catch (err) {
      console.error('!trend error:', err)
      await message.reply('❌ Failed to fetch trending data.')
    }
  }
})

client.once('ready', async () => {
  console.log(`✅ Logged in as ${client.user.tag}`)

  // === SEND WELCOME MESSAGE ===
  if (config.channelId) {
    try {
      const channel = await client.channels.fetch(config.channelId)
      
      const welcomeEmbed = new EmbedBuilder()
        .setTitle('🤖 Sinyal Telkomsel')
        .setDescription('Sinyal Telkomsel Bagus.')
        .setColor(0x5865F2) // Discord blurple
        .addFields(
          { 
            name: '📋 Commands', 
            value: [
              '`!setchannel` - Set channel untuk notifikasi',
              '`!last` - Lihat call terakhir dari Solbix',
              '`!listlast` - List 5 call terakhir',
              '`!trend <m5|h1|h6|h24>` - Lihat trending Pump.fun',
            ].join('\n'),
            inline: false 
          },
          {
            name: '🔔 Auto Notifications',
            value: 'Sinyal Telkomsel',
            inline: false
          }
        )
        .setFooter({ text: 'Sinyal Telkomsel Bot v1.0' })
        .setTimestamp()

      await channel.send({ embeds: [welcomeEmbed] })
    } catch (err) {
      console.error('Failed to send welcome message:', err.message)
    }
  } else {
    console.log('⚠️ No channel set. Use !setchannel in Discord to set a channel.')
  }

  // === STARTUP RUN (SEND LATEST) ===
  checkLatestCalls(false)

  // === POLLING ===
  setInterval(() => checkLatestCalls(false), 20_000)
})

// Debug: Check if token is loaded
console.log('DISCORD_TOKEN exists:', !!process.env.DISCORD_TOKEN)
console.log('DISCORD_TOKEN length:', process.env.DISCORD_TOKEN?.length || 0)

client.login(process.env.DISCORD_TOKEN)
