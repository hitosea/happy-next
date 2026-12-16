import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { View, Text, TextInput, Pressable, StyleSheet, KeyboardTypeOptions, useWindowDimensions, Keyboard } from 'react-native';
import { BaseModal } from './BaseModal';
import { PromptModalConfig } from '../types';
import { Modal } from '../ModalManager';
import { Typography } from '@/constants/Typography';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';

interface WebPromptModalProps {
    config: PromptModalConfig;
    onClose: () => void;
    onConfirm: (value: string | null) => void;
}

const DEFAULT_MODAL_WIDTH = 270;
const MODAL_HORIZONTAL_MARGIN = 32;

export function WebPromptModal({ config, onClose, onConfirm }: WebPromptModalProps) {
    const { theme } = useUnistyles();
    const { width: windowWidth } = useWindowDimensions();
    const [inputValue, setInputValue] = useState(config.defaultValue || '');
    const [checkboxChecked, setCheckboxChecked] = useState(config.checkbox?.defaultValue ?? false);
    const [visible, setVisible] = useState(true);
    const inputRef = useRef<TextInput>(null);
    const closingRef = useRef(false);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    useEffect(() => {
        Modal.setCheckboxState(config.id, checkboxChecked);
    }, [checkboxChecked, config.id]);

    // A modal shown over this one mid-fade unmounts it; it still has to leave the stack
    useEffect(() => () => {
        if (closingRef.current) onCloseRef.current();
    }, []);

    const dismissWithValue = useCallback((value: string | null) => {
        if (closingRef.current) return;
        closingRef.current = true;
        Keyboard.dismiss();
        onConfirm(value);
        setVisible(false);
    }, [onConfirm]);

    const handleCancel = useCallback(() => {
        dismissWithValue(null);
    }, [dismissWithValue]);

    const handleConfirm = useCallback(() => {
        dismissWithValue(inputValue);
    }, [dismissWithValue, inputValue]);

    const getKeyboardType = (): KeyboardTypeOptions => {
        switch (config.inputType) {
            case 'email-address':
                return 'email-address';
            case 'numeric':
                return 'numeric';
            default:
                return 'default';
        }
    };

    const modalWidth = Math.min(config.width ?? DEFAULT_MODAL_WIDTH, windowWidth - MODAL_HORIZONTAL_MARGIN);

    const styles = useMemo(() => StyleSheet.create({
        container: {
            backgroundColor: theme.colors.surface,
            borderRadius: 14,
            width: modalWidth,
            overflow: 'hidden',
            shadowColor: theme.colors.shadow.color,
            shadowOffset: {
                width: 0,
                height: 2
            },
            shadowOpacity: 0.25,
            shadowRadius: 4,
            elevation: 5
        },
        content: {
            paddingHorizontal: 16,
            paddingTop: 20,
            paddingBottom: 16,
            alignItems: 'center'
        },
        title: {
            fontSize: 17,
            textAlign: 'center',
            color: theme.colors.text,
            marginBottom: 4
        },
        message: {
            fontSize: 13,
            textAlign: 'center',
            color: theme.colors.text,
            marginTop: 4,
            lineHeight: 18
        },
        input: {
            width: '100%',
            height: 36,
            borderWidth: 1,
            borderColor: theme.colors.divider,
            borderRadius: 8,
            paddingHorizontal: 10,
            // Android's EditText pads ~10 top and bottom, which leaves less than a line inside 36
            paddingVertical: 0,
            marginTop: 16,
            fontSize: 14,
            color: theme.colors.text,
            backgroundColor: theme.colors.input.background
        },
        buttonContainer: {
            borderTopWidth: 1,
            borderTopColor: theme.colors.divider,
            flexDirection: 'row'
        },
        button: {
            flex: 1,
            paddingVertical: 11,
            alignItems: 'center',
            justifyContent: 'center'
        },
        buttonPressed: {
            backgroundColor: theme.colors.divider
        },
        buttonSeparator: {
            width: 1,
            backgroundColor: theme.colors.divider
        },
        buttonText: {
            fontSize: 17,
            color: theme.colors.textLink
        },
        cancelText: {
            fontWeight: '400'
        }
    }), [theme, modalWidth]);

    return (
        <BaseModal visible={visible} onClose={handleCancel} onExited={onClose} closeOnBackdrop={false}>
            <View style={styles.container}>
                <View style={styles.content}>
                    <Text style={[styles.title, Typography.default('semiBold')]}>
                        {config.title}
                    </Text>
                    {config.message && (
                        <Text style={[styles.message, Typography.default()]}>
                            {config.message}
                        </Text>
                    )}
                    <TextInput
                        ref={inputRef}
                        style={[styles.input, Typography.default()]}
                        value={inputValue}
                        onChangeText={setInputValue}
                        placeholder={config.placeholder}
                        placeholderTextColor={theme.colors.input.placeholder}
                        keyboardType={getKeyboardType()}
                        secureTextEntry={config.inputType === 'secure-text'}
                        autoCapitalize="none"
                        autoCorrect={false}
                        autoFocus={true}
                        onSubmitEditing={handleConfirm}
                        returnKeyType="done"
                    />
                    {config.checkbox && (
                        <Pressable
                            onPress={() => setCheckboxChecked(v => !v)}
                            style={{ flexDirection: 'row', alignItems: 'center', marginTop: 16, alignSelf: 'flex-start', paddingVertical: 2 }}
                        >
                            <Ionicons
                                name={checkboxChecked ? 'checkbox' : 'square-outline'}
                                size={18}
                                color={checkboxChecked ? theme.colors.textLink : theme.colors.textSecondary}
                            />
                            <Text style={[{ fontSize: 12, color: theme.colors.textSecondary, marginLeft: 6, flex: 1 }, Typography.default()]}>
                                {config.checkbox.label}
                            </Text>
                        </Pressable>
                    )}
                </View>
                
                <View style={styles.buttonContainer}>
                    <Pressable
                        style={({ pressed }) => [
                            styles.button,
                            pressed && styles.buttonPressed
                        ]}
                        onPress={handleCancel}
                    >
                        <Text style={[
                            styles.buttonText,
                            styles.cancelText,
                            Typography.default()
                        ]}>
                            {config.cancelText || t('common.cancel')}
                        </Text>
                    </Pressable>
                    <View style={styles.buttonSeparator} />
                    <Pressable
                        style={({ pressed }) => [
                            styles.button,
                            pressed && styles.buttonPressed
                        ]}
                        onPress={handleConfirm}
                    >
                        <Text style={[
                            styles.buttonText,
                            Typography.default('semiBold')
                        ]}>
                            {config.confirmText || t('common.ok')}
                        </Text>
                    </Pressable>
                </View>
            </View>
        </BaseModal>
    );
}