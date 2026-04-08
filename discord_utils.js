const { Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder, StringSelectMenuBuilder, WebhookClient, REST, Routes } = require('discord.js');
const fs = require('fs');
const path = require('path');

// Read config
const CONFIG_PATH = path.join(__dirname, 'config.json');
function getConfig() {
    if (!fs.existsSync(CONFIG_PATH)) return {};
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

let client = null;

async function startBot() {
    const config = getConfig();
    if (!config.discord_bot_token) {
        console.log('[Discord] No bot token provided. Skipping bot startup.');
        return;
    }

    client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });

    client.once('ready', () => {
        console.log(`[Discord] Logged in as ${client.user.tag}`);
    });

    client.on('interactionCreate', async interaction => {
        if (!interaction.isStringSelectMenu()) return;

        if (interaction.customId === 'nation_report_select') {
            await handleNationReport(interaction);
        }
    });

    try {
        await client.login(config.discord_bot_token);
    } catch (err) {
        console.error('[Discord] Failed to login:', err.message);
    }
}

async function sendWebhookUpdate(townsData) {
    const config = getConfig();
    // Prefer using the Bot to send messages if available, as it supports interactions better.
    // But user asked for Webhook specifically for the primary alert.
    // If we use a webhook, we can send components, but we can't receive events unless the bot is in the guild and configured.
    
    // Logic: If bot is running, use bot to send to a channel (if configured). 
    // If webhook URL is provided, use webhook. 
    // Note: Webhooks can send components, but interactions fail if no application handles them.
    
    // For now, let's implement the "Upkeep Alert" logic and the "Primary Alert".
    
    const lowUpkeepTowns = townsData.filter(t => t.days_rounded !== null && t.days_rounded <= 5 && t.nation === 'Alchak_Federation');
    const pingTowns = lowUpkeepTowns.filter(t => t.days_rounded <= 2);
    
    const embed = new EmbedBuilder()
        .setTitle('Daily Scrape Results')
        .setDescription(`Scraped ${townsData.length} towns.`)
        .setTimestamp();

    if (lowUpkeepTowns.length > 0) {
        const townNames = lowUpkeepTowns.map(t => `${t.town} (${t.days_rounded} days)${t.days_rounded <= 2 ? ' ⚠️' : ''}`).join('\n');
        embed.addFields({ name: '🏠 Towns with Low Upkeep (Alchak Federation)', value: townNames });
    }

    // Prepare message payload
    const payload = { embeds: [embed] };
    if (pingTowns.length > 0) {
        const rolePing = config.ping_role_id ? `<@&${config.ping_role_id}>` : "@Upkeep";
        payload.content = `${rolePing} (Alchak Federation Alert: Towns under 3 days!)`;
    }

    // Send via Webhooks defined in config
    if (config.webhooks && config.webhooks.length > 0) {
        for (const url of config.webhooks) {
            try {
                const webhook = new WebhookClient({ url });
                await webhook.send(payload);
                console.log('[Discord] Sent webhook update.');
            } catch (err) {
                console.error('[Discord] Webhook failed:', err.message);
            }
        }
    } else {
        console.log('[Discord] No webhooks configured.');
    }
}

async function handleNationReport(interaction) {
    const nation = interaction.values[0];
    const townsData = JSON.parse(fs.readFileSync(path.join(__dirname, 'towns.json'), 'utf8')).towns;
    
    const nationTowns = townsData.filter(t => t.nation === nation && t.days_rounded !== null && t.days_rounded <= 5);
    
    const embed = new EmbedBuilder()
        .setTitle(`Low Upkeep Report: ${nation}`)
        .setDescription(nationTowns.length > 0 
            ? nationTowns.map(t => `**${t.town}**: ${t.days_rounded} days${t.days_rounded <= 2 ? ' ⚠️' : ''}`).join('\n') 
            : "No towns with <= 5 days upkeep found in this nation.");

    await interaction.reply({ embeds: [embed], ephemeral: true });
}

async function sendNationSelectMenu(message) {
    try {
        const townsData = JSON.parse(fs.readFileSync(path.join(__dirname, 'towns.json'), 'utf8')).towns;
        const nations = [...new Set(townsData.map(t => t.nation).filter(n => n))].sort();
        
        // Discord select menus have a limit of 25 items. We might need to slice or group.
        // For now, we'll take the top 25 or just the first 25.
        const options = nations.slice(0, 25).map(n => ({
            label: n.substring(0, 100),
            value: n.substring(0, 100)
        }));

        const row = new ActionRowBuilder()
            .addComponents(
                new StringSelectMenuBuilder()
                    .setCustomId('nation_report_select')
                    .setPlaceholder('Select a nation')
                    .addOptions(options)
            );

        await message.reply({ content: 'Use the dropdown list below to choose a nation.', components: [row] });
    } catch (err) {
        console.error('[Discord] Failed to send menu:', err);
        await message.reply('Failed to load nation data.');
    }
}

module.exports = { startBot, sendWebhookUpdate };
