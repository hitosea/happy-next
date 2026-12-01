import * as React from 'react';
import { View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { ToolSectionView } from '../../tools/ToolSectionView';
import { extractTodoItems, resolveTodoDisplayStatus, type TodoItem, type TodoStatus } from '../todoItems';

export type Todo = TodoItem;

function getTodoIcon(status: TodoStatus): string {
    switch (status) {
        case 'completed':
            return '☑';
        case 'failed':
            return '☒';
        case 'skipped':
            return '⊘';
        case 'in_progress':
        case 'pending':
        default:
            return '☐';
    }
}

export const TodoView = React.memo<ToolViewProps>(({ tool }) => {
    const todosList = extractTodoItems(tool.input, tool.result);

    if (todosList.length > 0) {
        return (
            <ToolSectionView>
                <View style={styles.container}>
                    {todosList.map((todo, index) => {
                        const displayStatus = resolveTodoDisplayStatus(todo);
                        const icon = getTodoIcon(displayStatus);

                        let statusStyle = styles.pendingText;
                        if (displayStatus === 'completed') {
                            statusStyle = styles.completedText;
                        } else if (displayStatus === 'in_progress') {
                            statusStyle = styles.inProgressText;
                        } else if (displayStatus === 'failed') {
                            statusStyle = styles.failedText;
                        } else if (displayStatus === 'skipped') {
                            statusStyle = styles.skippedText;
                        }

                        return (
                            <View key={todo.id || `todo-${index}`} style={styles.todoItem}>
                                <Text style={[styles.todoText, statusStyle]}>
                                    {icon} {todo.content}
                                </Text>
                            </View>
                        );
                    })}
                </View>
            </ToolSectionView>
        );
    }

    return null;
});

const styles = StyleSheet.create((theme) => ({
    container: {
        gap: 4,
    },
    todoItem: {
        paddingVertical: 2,
    },
    todoText: {
        fontSize: 14,
        color: theme.colors.text,
        flex: 1,
    },
    completedText: {
        color: theme.colors.success,
        textDecorationLine: 'line-through',
    },
    inProgressText: {
        color: theme.colors.textLink,
    },
    pendingText: {
        color: theme.colors.textSecondary,
    },
    failedText: {
        color: theme.colors.warningCritical,
    },
    skippedText: {
        color: theme.colors.textSecondary,
        textDecorationLine: 'line-through',
        opacity: 0.75,
    },
}));
