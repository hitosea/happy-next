import * as React from 'react';
import { Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { ProjectSkillSummary } from 'happy-wire';
import { ItemGroup } from '@/components/ItemGroup';
import { Typography } from '@/constants/Typography';
import { EmptySectionContent, formatAgentsInline } from './shared';
import { t } from '@/text';

export interface ProjectSkillsSectionProps {
    skills: readonly ProjectSkillSummary[];
    firstGroupHeaderStyle?: StyleProp<ViewStyle>;
}

export const ProjectSkillsSection = React.memo<ProjectSkillsSectionProps>(({ skills, firstGroupHeaderStyle }) => {
    const { theme } = useUnistyles();

    return (
        <ItemGroup
            title={
                skills.length > 0
                    ? `${t('projectSettings.skills.sectionTitle')} (${skills.length})`
                    : t('projectSettings.skills.sectionTitle')
            }
            headerStyle={firstGroupHeaderStyle}
            footer={t('projectSettings.skills.sectionFooter')}
        >
            {skills.length === 0 ? (
                <EmptySectionContent
                    title={t('projectSettings.skills.emptyTitle')}
                    description={t('projectSettings.skills.emptyDesc')}
                />
            ) : (
                skills.map((skill, idx) => {
                    const isLast = idx === skills.length - 1;
                    return (
                        <View
                            key={`${skill.sourceDir}:${skill.relativePath}`}
                            style={[styles.row, !isLast && styles.rowBorder]}
                        >
                            <View style={styles.iconBox}>
                                <Ionicons name="sparkles-outline" size={16} color={theme.colors.textLink} />
                            </View>
                            <View style={styles.body}>
                                <Text style={styles.name} numberOfLines={1}>
                                    {skill.name}
                                </Text>
                                {skill.description ? (
                                    <Text style={styles.desc} numberOfLines={2}>
                                        {skill.description}
                                    </Text>
                                ) : null}
                                <Text style={styles.metaLine} numberOfLines={1} ellipsizeMode="middle">
                                    {skill.relativePath}
                                    {skill.agents.length > 0 ? ` · ${formatAgentsInline(skill.agents)}` : ''}
                                </Text>
                            </View>
                        </View>
                    );
                })
            )}
        </ItemGroup>
    );
});

const styles = StyleSheet.create((theme) => ({
    row: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 12,
    },
    rowBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    iconBox: {
        width: 30,
        height: 30,
        borderRadius: 8,
        backgroundColor: 'rgba(0, 122, 255, 0.10)',
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 2,
    },
    body: {
        flex: 1,
        minWidth: 0,
        gap: 4,
    },
    name: {
        fontSize: 14.5,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    desc: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    metaLine: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginTop: 1,
        ...Typography.mono(),
    },
}));
