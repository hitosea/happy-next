import * as React from 'react';
import { Stack } from 'expo-router';
import { InboxView } from '@/components/InboxView';
import { InboxHeaderRight } from '@/components/InboxHeaderRight';

export default function InboxPage() {
    return (
        <>
            <Stack.Screen
                options={{
                    headerRight: () => <InboxHeaderRight />,
                }}
            />
            <InboxView />
        </>
    );
}
