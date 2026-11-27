import * as React from 'react';
import { Platform, TextInput } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

export type AnswerInputHandle = { blur: () => void; focus: () => void };

export type AnswerInputProps = {
    defaultValue: string;
    placeholder: string;
    secure?: boolean;
    onChangeText: (text: string) => void;
    onFocus: () => void;
    onBlur: () => void;
    /** Enter on the web, the return key of a single-line (secret) field on native. */
    onSubmit: () => void;
    /** Web: ArrowUp with the caret at the very start, to hand the keyboard back to the options. */
    onExitUp?: () => void;
};

// Half of what a 20pt line adds over the 14pt system font's own line height (~16.7pt).
const IOS_LINE_HEIGHT_SHIFT = 1.5;

/**
 * The free-text answer row of the question panel: a multi-line field that grows with its text up
 * to a few lines and then scrolls (a secret answer stays a single masked line).
 *
 * Uncontrolled on purpose — it seeds from the draft once and only reports edits — because a
 * controlled field re-applies every keystroke after a JS round trip, which shows as the text
 * jittering while typing on native.
 *
 * Lines are 20pt, the option rows' line box. iOS gives a field's extra line height (20pt over the
 * 14pt system font's ~16.7pt) all to the space above each line's glyphs, so the text sits ~1.6pt
 * low in its box: the field is shifted up by that much there, every line alike. Android and the
 * web split the extra evenly. So the first line's text is centred in its 20pt box everywhere, and
 * the row's icon, aligned to that box like an option's, stays beside the first line as it wraps.
 */
export const AskUserQuestionAnswerInput = React.forwardRef<AnswerInputHandle, AnswerInputProps>((props, ref) => {
    const { theme } = useUnistyles();
    const inputRef = React.useRef<TextInput>(null);
    React.useImperativeHandle(ref, () => ({
        blur: () => inputRef.current?.blur(),
        focus: () => inputRef.current?.focus(),
    }), []);

    if (props.secure) {
        return (
            <TextInput
                ref={inputRef}
                style={styles.secure}
                defaultValue={props.defaultValue}
                onChangeText={props.onChangeText}
                onFocus={props.onFocus}
                onBlur={props.onBlur}
                placeholder={props.placeholder}
                placeholderTextColor={theme.colors.input.placeholder}
                secureTextEntry
                submitBehavior="submit"
                onSubmitEditing={props.onSubmit}
            />
        );
    }

    return (
        <TextInput
            ref={inputRef}
            style={styles.input}
            defaultValue={props.defaultValue}
            onChangeText={props.onChangeText}
            onFocus={props.onFocus}
            onBlur={props.onBlur}
            placeholder={props.placeholder}
            placeholderTextColor={theme.colors.input.placeholder}
            multiline
            submitBehavior="newline"
            textAlignVertical="top"
        />
    );
});

const styles = StyleSheet.create((theme) => ({
    input: {
        flex: 1,
        fontSize: 14,
        lineHeight: 20,
        maxHeight: 120,
        padding: 0,
        paddingTop: 0,
        paddingBottom: 0,
        includeFontPadding: false,
        color: theme.colors.text,
        ...(Platform.OS === 'ios' ? { top: -IOS_LINE_HEIGHT_SHIFT } : {}),
    },
    // No lineHeight: a single-line iOS field shifts its text while typing when one is set.
    secure: {
        flex: 1,
        fontSize: 14,
        height: 20,
        padding: 0,
        includeFontPadding: false,
        color: theme.colors.text,
    },
}));
