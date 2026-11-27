import * as React from 'react';
import { View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { ToolSectionView } from '../ToolSectionView';
import { askUserQuestionDraftKey } from '@/sync/askUserQuestionDraft';
import { parseAskQuestions, type AskQuestion } from '@/sync/askUserQuestionAnswers';
import { storage } from '@/sync/storage';
import { t } from '@/text';

interface AskUserQuestionResult {
    answers?: Record<string, string>;
}

const getAnswerForQuestion = (answers: Record<string, string> | undefined, question: AskQuestion): string | undefined => {
    if (!answers) {
        return undefined;
    }

    const answer = (question.id ? answers[question.id] : undefined) || answers[question.question] || answers[question.header];
    return question.isSecret && answer ? '********' : answer;
};

/**
 * The chat row of an `AskUserQuestion` call shows only its outcome. The question is answered in
 * the panel docked over the composer (AskUserQuestionPanel); while it waits, the row is one line.
 */
export const AskUserQuestionView = React.memo<ToolViewProps>(({ tool, sessionId }) => {
    const questions = React.useMemo(() => parseAskQuestions(tool.input), [tool.input]);

    // The answer in progress is drafted by the panel; once the call has run its course the
    // answers are on the tool itself and the draft has nothing left to hold.
    const isToolFinished = tool.state === 'completed' || tool.state === 'error';
    const toolKey = askUserQuestionDraftKey(tool);
    React.useEffect(() => {
        if (!isToolFinished || !sessionId || !toolKey) return;
        if (storage.getState().askUserQuestionDrafts[sessionId]?.[toolKey]) {
            storage.getState().setAskUserQuestionDraft(sessionId, toolKey, null);
        }
    }, [isToolFinished, sessionId, toolKey]);

    if (questions.length === 0) {
        return null;
    }

    if (tool.state === 'running') {
        return (
            <ToolSectionView>
                <Text style={styles.statusText}>{t('tools.askUserQuestion.awaitingAnswer')}</Text>
            </ToolSectionView>
        );
    }

    // Some historical/completed payloads store answers only in `result.answers`, not in
    // `permission.answers`, so read both sources.
    const result = tool.result as AskUserQuestionResult | undefined;
    const persistedAnswers = tool.permission?.answers || result?.answers;
    const hasAnyAnswer = questions.some((q) => !!getAnswerForQuestion(persistedAnswers, q));

    if (!hasAnyAnswer) {
        return (
            <ToolSectionView>
                <Text style={styles.statusText}>{t('tools.askUserQuestion.skipped')}</Text>
            </ToolSectionView>
        );
    }

    return (
        <ToolSectionView>
            <View style={styles.submittedContainer}>
                {questions.map((q, qIndex) => (
                    <View key={qIndex} style={styles.submittedItem}>
                        <Text style={styles.submittedHeader}>{q.header || q.question}:</Text>
                        <Text style={styles.submittedValue}>{getAnswerForQuestion(persistedAnswers, q) || t('tools.askUserQuestion.skipped')}</Text>
                    </View>
                ))}
            </View>
        </ToolSectionView>
    );
});

const styles = StyleSheet.create((theme) => ({
    statusText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
    },
    submittedContainer: {
        gap: 8,
    },
    submittedItem: {
        flexDirection: 'row',
        gap: 8,
    },
    submittedHeader: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    submittedValue: {
        fontSize: 13,
        color: theme.colors.text,
        flex: 1,
    },
}));
