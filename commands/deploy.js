const image = 'chamburr/modmail-bot';
const repo = 'chamburr/elements';
const file = 'radon/modmail/docker-compose.yml';
const pattern = /(ghcr\.io\/chamburr\/modmail-bot:latest@)(sha256:[a-f0-9]{64})/g;

const pending = new Map();

const resolveDigest = async reference => {
    const auth = await fetch(`https://ghcr.io/token?scope=repository:${image}:pull`);
    if (!auth.ok) throw new Error(`Registry auth failed (${auth.status})`);
    const { token } = await auth.json();

    const res = await fetch(`https://ghcr.io/v2/${image}/manifests/${reference}`, {
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: [
                'application/vnd.oci.image.index.v1+json',
                'application/vnd.docker.distribution.manifest.list.v2+json',
                'application/vnd.oci.image.manifest.v1+json',
                'application/vnd.docker.distribution.manifest.v2+json'
            ].join(', ')
        }
    });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`Registry lookup failed (${res.status})`);

    const manifest = await res.json();

    return {
        digest: res.headers.get('docker-content-digest'),
        deployable: manifest.manifests
            ? manifest.manifests.some(m => m.platform?.architecture !== 'unknown')
            : ['application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json'].includes(
                  manifest.config?.mediaType
              )
    };
};

const github = async (bot, method, path, body) => {
    const res = await fetch(`https://api.github.com${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${bot.config.github.token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'modmail-helper'
        },
        body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
        const err = new Error(`GitHub request failed (${res.status}): ${data.message ?? 'unknown error'}`);
        err.status = res.status;
        throw err;
    }

    return data;
};

const short = digest => digest.slice(7, 14);

const fail = (interaction, title, description) =>
    interaction.editOriginalMessage({
        content: '',
        embeds: [{ title, description, color: 0xff0000 }],
        components: []
    });

module.exports = {
    run: async (bot, interaction) => {
        const option = interaction.data.options?.find(o => o.name === 'digest');

        await interaction.defer(64);

        try {
            let digest;

            if (option) {
                if (!/^[a-f0-9]{64}$/.test(option.value)) {
                    await fail(interaction, 'Invalid Digest', 'The digest must be 64 lowercase hex characters.');
                    return;
                }

                const result = await resolveDigest(`sha256:${option.value}`);

                if (!result) {
                    await fail(interaction, 'Unknown Image', `No ${image} image has the digest \`${option.value}\`.`);
                    return;
                }

                if (!result.deployable) {
                    await fail(interaction, 'Invalid Image', `The digest \`${option.value}\` is not a runnable image.`);
                    return;
                }

                digest = result.digest;
            } else {
                const result = await resolveDigest('latest');
                if (!result) throw new Error(`Could not find the latest ${image} image`);
                if (!result.deployable) throw new Error(`The latest ${image} image is not a runnable image`);
                digest = result.digest;
            }

            const data = await github(bot, 'GET', `/repos/${repo}/contents/${file}?ref=main`);
            const content = Buffer.from(data.content, 'base64').toString('utf8');
            const matches = [...content.matchAll(pattern)];

            if (matches.length !== 1) {
                throw new Error(`Expected one modmail-bot image in ${file}, found ${matches.length}`);
            }

            const current = matches[0][2];

            if (current === digest) {
                await interaction.editOriginalMessage({ content: `modmail-bot is already on \`${short(digest)}\`.` });
                return;
            }

            pending.set(interaction.id, {
                user: interaction.member.id,
                interaction,
                digest,
                current,
                content,
                sha: data.sha,
                timeout: setTimeout(() => {
                    pending.delete(interaction.id);
                    interaction
                        .editOriginalMessage({ content: 'Timed out.', embeds: [], components: [] })
                        .catch(() => {});
                }, 60000)
            });

            await interaction.editOriginalMessage({
                embeds: [
                    {
                        title: 'Deploy modmail-bot?',
                        description: `**Current:** \`${current}\`\n**New:** \`${digest}\``,
                        color: 0xffd700
                    }
                ],
                components: [
                    {
                        type: 1,
                        components: [
                            {
                                type: 2,
                                style: 3,
                                label: 'Confirm',
                                custom_id: `${module.exports.definition.name}:confirm:${interaction.id}`
                            },
                            {
                                type: 2,
                                style: 4,
                                label: 'Cancel',
                                custom_id: `${module.exports.definition.name}:cancel:${interaction.id}`
                            }
                        ]
                    }
                ]
            });
        } catch (err) {
            console.error(err);
            await fail(interaction, 'Error', '```' + err.toString().substr(0, 2000) + '```').catch(() => {});
        }
    },
    component: async (bot, interaction) => {
        const [, action, id] = interaction.data.custom_id.split(':');
        const deploy = pending.get(id);

        if (deploy && interaction.member.id !== deploy.user) {
            await interaction.createMessage({
                embeds: [
                    {
                        title: 'Permission Denied',
                        description: 'Only the person who ran this command can use these buttons.',
                        color: 0xff0000
                    }
                ],
                flags: 64
            });
            return;
        }

        await interaction.deferUpdate();

        if (!deploy) {
            await interaction.editOriginalMessage({ content: 'Expired.', embeds: [], components: [] });
            return;
        }

        clearTimeout(deploy.timeout);
        pending.delete(id);

        if (action !== 'confirm') {
            await interaction.editOriginalMessage({ content: 'Cancelled.', embeds: [], components: [] });
            return;
        }

        await interaction.editOriginalMessage({ content: 'Pushing...', embeds: [], components: [] });

        try {
            const result = await github(bot, 'PUT', `/repos/${repo}/contents/${file}`, {
                message: `build(docker): update modmail-bot to ${short(deploy.digest)}`,
                content: Buffer.from(deploy.content.replace(pattern, `$1${deploy.digest}`)).toString('base64'),
                sha: deploy.sha,
                branch: 'main'
            });

            await interaction.editOriginalMessage({
                content: `Pushed [\`${result.commit.sha.slice(0, 7)}\`](<${result.commit.html_url}>), modmail-bot \`${short(deploy.current)}\` → \`${short(deploy.digest)}\`.`
            });
        } catch (err) {
            console.error(err);

            if (err.status === 409) {
                await fail(interaction, 'Conflict', `${file} changed after the confirmation. Run /deploy again.`);
                return;
            }

            await fail(interaction, 'Error', '```' + err.toString().substr(0, 2000) + '```').catch(() => {});
        }
    },
    definition: {
        name: 'deploy',
        description: 'Deploy a modmail-bot image',
        permission: 'admin',
        options: [{ type: 3, name: 'digest', description: 'Image digest, defaults to latest', required: false }],
        default_member_permissions: '32'
    }
};
