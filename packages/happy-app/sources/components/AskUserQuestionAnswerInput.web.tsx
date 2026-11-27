import * as React from 'react';
import { TextInput } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import TextareaAutosize from 'react-textarea-autosize';
import { Typography } from '@/constants/Typography';
import type { AnswerInputHandle, AnswerInputProps } from './AskUserQuestionAnswerInput';

export type { AnswerInputHandle, AnswerInputProps } from './AskUserQuestionAnswerInput';

/**
 * Web variant of the panel's free-text answer row. A react-native-web textarea keeps a fixed
 * height, so the auto-growing one the composer uses (MultiTextInput.web) stands in for it.
 * Enter answers (next question / submit); Shift+Enter adds a line; ArrowUp at the very start goes
 * back up to the options.
 */
export const AskUserQuestionAnswerInput = React.forwardRef<AnswerInputHandle, AnswerInputProps>((props, ref) => {
    const { theme } = useUnistyles();
    const textareaRef = React.useRef<HTMLTextAreaElement>(null);
    const secureRef = React.useRef<TextInput>(null);
    React.useImperativeHandle(ref, () => ({
        blur: () => {
            textareaRef.current?.blur();
            secureRef.current?.blur();
        },
        focus: () => {
            textareaRef.current?.focus();
            secureRef.current?.focus();
        },
    }), []);

    if (props.secure) {
        return (
            <TextInput
                ref={secureRef}
                style={{ flex: 1, fontSize: 14, lineHeight: 20, padding: 0, color: theme.colors.text, outlineStyle: 'none' } as any}
                defaultValue={props.defaultValue}
                onChangeText={props.onChangeText}
                onFocus={props.onFocus}
                onBlur={props.onBlur}
                placeholder={props.placeholder}
                placeholderTextColor={theme.colors.input.placeholder}
                secureTextEntry
                onSubmitEditing={props.onSubmit}
            />
        );
    }

    return (
        <TextareaAutosize
            ref={textareaRef}
            style={{
                flex: 1,
                minWidth: 0,
                padding: 0,
                margin: 0,
                fontSize: '14px',
                lineHeight: '20px',
                color: theme.colors.text,
                border: 'none',
                outline: 'none',
                resize: 'none',
                backgroundColor: 'transparent',
                fontFamily: Typography.default().fontFamily,
            }}
            defaultValue={props.defaultValue}
            placeholder={props.placeholder}
            maxRows={6}
            onChange={(event) => props.onChangeText(event.target.value)}
            onFocus={props.onFocus}
            onBlur={props.onBlur}
            onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    props.onSubmit();
                    return;
                }
                const target = event.currentTarget;
                if (event.key === 'ArrowUp' && props.onExitUp && !event.shiftKey && target.selectionStart === 0 && target.selectionEnd === 0) {
                    event.preventDefault();
                    props.onExitUp();
                }
            }}
        />
    );
});
